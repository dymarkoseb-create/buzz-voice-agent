"use strict";

// ============================================================
// WERSJA TESTOWA WIDGETU — nie jest wgrywana na buzzwind.ai.
// Produkcyjny plik to static/widget/agent.js i pozostaje bez zmian.
// Strona testowa: /widget/nowy.html
// ============================================================

// ============================================================
// KONFIGURACJA
// ============================================================

// Adres backendu — jedyne miejsce do podmiany.
const BACKEND = "https://agent.buzzwind.ai";

// Sekcja strony. Backend dokleja ją do instrukcji agenta.
const SEKCJA = "start";

// Wariant sesji. "test" prosi backend o prompt testowy i o oddanie
// sterowania turami widgetowi. Backend uzna to tylko przy włączonej
// fladze serwera — dlatego i tak sprawdzamy, co naprawdę przyszło.
const WARIANT = "test";

// Endpoint OpenAI do wymiany SDP (interfejs GA).
// Bez nagłówka OpenAI-Beta i bez parametru ?model=
// — konfiguracja sesji jest związana z kluczem efemerycznym.
const OPENAI_SDP_URL = "https://api.openai.com/v1/realtime/calls";

// Nazwa kanału danych zgodna z dokumentacją Realtime.
const KANAL_ZDARZEN = "oai-events";

// Konfiguracja sesji — model, głos, instrukcje, narzędzia,
// VAD i transkrypcja wejścia — pochodzi w całości z backendu
// z /api/session. Widget niczego tutaj nie nadpisuje.

// Nazwa narzędzia zdefiniowanego po stronie serwera.
const NARZEDZIE = "zapisz_prosbe_o_kontakt";

const NARZEDZIE_URL = BACKEND + "/api/tool/zapisz-prosbe-o-kontakt";
const SESJA_URL = BACKEND + "/api/session";
const TTS_TOKEN_URL = BACKEND + "/api/tts/token";
const TRANSKRYPT_WPIS_URL = BACKEND + "/api/transkrypt/wpis";
const TRANSKRYPT_KONIEC_URL = BACKEND + "/api/transkrypt/koniec";
const ELEVENLABS_TTS_URL = "wss://api.elevenlabs.io/v1/text-to-speech/";
const TTS_SAMPLE_RATE = 24000;
const TTS_START_MARGIN = 0.02;

// Petla echa. Dzwiek TTS z Web Audio nie jest dla przegladarki
// sygnalem odniesienia do tlumienia echa, wiec przepuszczamy go
// przez lokalne polaczenie WebRTC: AudioContext -> strumien ->
// pcPetlaA -> pcPetlaB -> <audio>. Dopiero wtedy AEC ma co odjac
// od sygnalu mikrofonu i mikrofon moze zostac otwarty.
//
// Czy to faktycznie dziala w danej przegladarce, sprawdzamy
// pomiarem podczas pierwszej wypowiedzi Buzza, nie wykrywaniem
// po nazwie przegladarki.
const PROG_AEC_RMS = 0.08;
const AEC_PROBEK = 20;
const AEC_PROBKA_MS = 50;

// Kiedy Buzz milknie. Pojedyncze potaknięcie go nie przerywa, więc
// na początek mowy rozmówcy tylko ściszamy. Zatrzymujemy, gdy mowa
// trwa dłużej niż PROG_ZDANIA_MS (rozmówca zaczął zdanie) albo gdy
// transkrypcja pokaże słowo zatrzymania lub prawdziwą wypowiedź.
const PROG_ZDANIA_MS = 600;
const SCISZENIE_PODCZAS_MOWY = 0.25;
const SCISZENIE_MS = 80;
const PROG_SLOW_ZDANIA = 3;
const WATCHDOG_RESPONSE_MS = 2000;

// Potaknięcia nie liczą się do progu słów, także powtórzone
// ("tak, tak, tak"). Słowa zatrzymania działają już przy jednym.
const POTAKNIECIA = [
  "mhm", "aha", "yhm", "no", "tak", "okej", "ok", "mm", "uhm"
];
const SLOWA_ZATRZYMANIA = [
  "stop", "poczekaj", "czekaj", "zaczekaj", "chwila", "moment"
];

// Zapis fonetyczny wyłącznie dla syntezy mowy (polski głos ElevenLabs
// czyta "Buzzwind" po angielsku). Transkrypcja na ekranie zostaje bez zmian.
const PODMIANY_WYMOWY = [
  [/Buzzwind/gi, "Buzłind"]
];

// Liczby, kwoty i procenty czytane słowami. ElevenLabs czyta "2 490 zł"
// nierówno i gubi separator tysięcy, więc do syntezy idzie zapis słowny.
// Na ekran i do transkryptu trafiają nadal cyfry — tak samo jak przy
// PODMIANY_WYMOWY, bo tekstDoSyntezy jest używane tylko dla ElevenLabs.
const LICZBY_JEDNOSCI = [
  "zero", "jeden", "dwa", "trzy", "cztery",
  "pięć", "sześć", "siedem", "osiem", "dziewięć"
];
const LICZBY_NASTOKI = [
  "dziesięć", "jedenaście", "dwanaście", "trzynaście", "czternaście",
  "piętnaście", "szesnaście", "siedemnaście", "osiemnaście", "dziewiętnaście"
];
const LICZBY_DZIESIATKI = [
  "", "", "dwadzieścia", "trzydzieści", "czterdzieści",
  "pięćdziesiąt", "sześćdziesiąt", "siedemdziesiąt",
  "osiemdziesiąt", "dziewięćdziesiąt"
];
const LICZBY_SETKI = [
  "", "sto", "dwieście", "trzysta", "czterysta",
  "pięćset", "sześćset", "siedemset", "osiemset", "dziewięćset"
];

// Powyżej sześciu cyfr nie zamieniamy: numer telefonu ma zostać
// numerem telefonu, a nie wypowiedzianą liczbą.
const LICZBY_MAX_CYFR = 6;

// Dopasowania w tej kolejności. Najpierw z jednostką, bo "2 490 zł"
// rozbite na liczby samotne przeczytałoby się jako "dwa" i "czterysta
// dziewięćdziesiąt". Separator tysięcy: zwykła spacja albo twarda.
const WZOR_KWOTY = /(\d[\d  ]*?) *zł(?![\w])/g;
const WZOR_PROCENTY = /(\d[\d  ]*?) *%/g;
const WZOR_LICZBY = /([^\w.,-]|^)(\d[\d  ]*\d|\d)(?![\w.,-])/g;

function cyfryLiczby(zapis) {
  return zapis.replace(/[  ]/g, "");
}

// Polska odmiana po liczbie: 1 -> pojedyncza, 2-4 -> mnoga,
// pozostałe -> dopełniacz. Nastki (11-14) zawsze dopełniacz.
function formaLiczby(liczba, jedna, kilka, wiele) {
  const reszta100 = liczba % 100;
  const reszta10 = liczba % 10;

  if (liczba === 1) return jedna;
  if (reszta100 >= 12 && reszta100 <= 14) return wiele;
  if (reszta10 >= 2 && reszta10 <= 4) return kilka;

  return wiele;
}

function slownieDoTysiaca(liczba) {
  const czesci = [];
  const setki = Math.floor(liczba / 100);
  const reszta = liczba % 100;

  if (setki) czesci.push(LICZBY_SETKI[setki]);

  if (reszta >= 10 && reszta <= 19) {
    czesci.push(LICZBY_NASTOKI[reszta - 10]);
  } else {
    const dziesiatki = Math.floor(reszta / 10);
    const jednosci = reszta % 10;

    if (dziesiatki) czesci.push(LICZBY_DZIESIATKI[dziesiatki]);
    if (jednosci) czesci.push(LICZBY_JEDNOSCI[jednosci]);
  }

  return czesci.join(" ");
}

function liczbaSlownie(liczba) {
  if (liczba === 0) return LICZBY_JEDNOSCI[0];

  const tysiace = Math.floor(liczba / 1000);
  const reszta = liczba % 1000;
  const czesci = [];

  if (tysiace === 1) {
    czesci.push("tysiąc");
  } else if (tysiace > 1) {
    czesci.push(slownieDoTysiaca(tysiace));
    czesci.push(formaLiczby(tysiace, "tysiąc", "tysiące", "tysięcy"));
  }

  if (reszta) czesci.push(slownieDoTysiaca(reszta));

  return czesci.join(" ");
}

function liczbyNaSlowa(tekst) {
  if (typeof tekst !== "string" || tekst === "") return tekst;

  let wynik = tekst.replace(WZOR_KWOTY, function (dopasowanie, zapis) {
    const cyfry = cyfryLiczby(zapis);

    if (cyfry.length > LICZBY_MAX_CYFR) return dopasowanie;

    const liczba = parseInt(cyfry, 10);

    return liczbaSlownie(liczba) + " " +
      formaLiczby(liczba, "złoty", "złote", "złotych");
  });

  wynik = wynik.replace(WZOR_PROCENTY, function (dopasowanie, zapis) {
    const cyfry = cyfryLiczby(zapis);

    if (cyfry.length > LICZBY_MAX_CYFR) return dopasowanie;

    // "procent" jest nieodmienne: dwadzieścia trzy procent.
    return liczbaSlownie(parseInt(cyfry, 10)) + " procent";
  });

  wynik = wynik.replace(WZOR_LICZBY, function (dopasowanie, przed, zapis) {
    const cyfry = cyfryLiczby(zapis);

    if (cyfry.length > LICZBY_MAX_CYFR) return dopasowanie;

    return przed + liczbaSlownie(parseInt(cyfry, 10));
  });

  return wynik;
}

function tekstDoSyntezy(tekst) {
  const zLiczbami = liczbyNaSlowa(tekst);

  return PODMIANY_WYMOWY.reduce(function (wynik, para) {
    return wynik.replace(para[0], para[1]);
  }, zLiczbami);
}


// ============================================================
// STAN
// ============================================================

let pc = null;
let dc = null;
let mikrofon = null;
let audio = null;
let aktywny = false;
let outputMode = "audio";

// Tekst odpowiedzi jest składany osobno dla każdego response_id.
// Wewnątrz odpowiedzi zachowujemy też podział na item/content, żeby
// równoległe fragmenty nie zostały ze sobą pomieszane.
const buforyTekstu = new Map();
const zakonczoneOdpowiedziTekstowe = new Set();
const anulowaneOdpowiedziTekstowe = new Set();

// call_id już obsłużone — zabezpieczenie przed dwukrotnym
// wywołaniem tego samego narzędzia.
const obsluzoneWywolania = new Set();

let ttsSocket = null;
let ttsSocketState = "absent";
let ttsSocketPromise = null;
let ttsSocketReject = null;
let ttsTokenPromise = null;
let ttsTokenAbortController = null;
let ttsTokenConfig = null;
let ttsAudioContext = null;
let ttsNextAudioTime = 0;
let ttsGeneration = 0;
let ttsContextCounter = 0;
const ttsContexts = new Map();
const ttsContextByResponse = new Map();
const ttsSentResponses = new Set();
const ttsSources = new Set();
const ttsUtteranceQueue = [];
let ttsActiveUtterance = null;
let ttsAnalyser = null;
let micAnalyser = null;
let vizRaf = null;
let mowiAgent = false;

// Dane rozmowy transkryptu z /api/session. null = zapis nieaktywny
// i cala sciezka transkryptu jest wtedy bezczynna.
let transkrypt = null;
let mikrofonWyciszonyRecznie = false;
let mikrofonWyciszonyPrzezTts = false;
let odciszenieTimer = null;
const MIC_UNMUTE_DELAY_MS = 300;

// Lancuch wyjscia TTS i stan petli echa.
let ttsMasterGain = null;
let ttsWyjscie = null;
let petlaDest = null;
let petlaA = null;
let petlaB = null;
let petlaAudio = null;
let petlaEchaDziala = false;

// Polduplex jest teraz sciezka zapasowa: wlacza sie tylko wtedy,
// gdy petla sie nie zestawila albo pomiar wykazal, ze AEC nie dziala.
let polduplexWymuszony = false;
let aecProbki = [];
let aecOceniony = false;
let aecPomiarPrzerwany = false;
let aecTimer = null;

// Sterowanie turami. Włącza się tylko wtedy, gdy backend faktycznie
// wyłączył create_response — inaczej odpowiedzi tworzy serwer
// i widget nie ma prawa się w to wtrącać.
let recznieSterujemyTurami = false;
let buzzMowilPrzyStarcie = false;
let progZdaniaTimer = null;
let pozycjaDoDecyzji = null;
let watchdogResponse = null;

// Pomiar opóźnienia syntezy. Tekst idzie do ElevenLabs dopiero po
// output_text.done, więc całe generowanie odpowiedzi jest czekaniem.
// Mierzymy je, żeby wiedzieć, czy przyrostowe wysyłanie ma sens.
// Sam sposób wysyłania zostaje bez zmian.
const czasyTekstu = new Map();
let turaZamknietaO = 0;

// Mikrofon zostaje otwarty, dopoki petla dziala i pomiar jej nie
// podwazyl. Kazde przejscie na polduplex jest logowane osobno.
function polduplexAktywny() {
  return !petlaEchaDziala || polduplexWymuszony;
}

function zastosujStanMikrofonu() {
  if (!mikrofon) return;
  const wlaczony = !mikrofonWyciszonyRecznie && !mikrofonWyciszonyPrzezTts;
  mikrofon.getAudioTracks().forEach(function (sciezka) {
    sciezka.enabled = wlaczony;
  });
}

// Wyciszenie na czas mowy agenta. Odciszenie z opóźnieniem,
// żeby ogon echa z głośnika nie uruchomił VAD.
function wyciszNaCzasTts() {
  if (!polduplexAktywny()) return;
  if (odciszenieTimer) {
    clearTimeout(odciszenieTimer);
    odciszenieTimer = null;
  }
  if (!mikrofonWyciszonyPrzezTts) {
    mikrofonWyciszonyPrzezTts = true;
    zastosujStanMikrofonu();
    diagnostykaTts("mic_muted_for_tts");
  }
}

function odciszPoTts() {
  if (odciszenieTimer) clearTimeout(odciszenieTimer);
  odciszenieTimer = setTimeout(function () {
    odciszenieTimer = null;
    if (!aktywny || ttsSources.size > 0 ||
        ttsUtteranceQueue.length > 0 || ttsActiveUtterance) return;
    mikrofonWyciszonyPrzezTts = false;
    zastosujStanMikrofonu();
    diagnostykaTts("mic_unmuted_after_tts");
  }, MIC_UNMUTE_DELAY_MS);
}

function buzzMowi() {
  return mowiAgent ||
    ttsSources.size > 0 ||
    ttsActiveUtterance !== null ||
    ttsUtteranceQueue.length > 0;
}

function ustawGlosnoscTts(wartosc, msRampy) {
  if (!ttsMasterGain || !ttsAudioContext) return;

  const parametr = ttsMasterGain.gain;

  try {
    if (typeof parametr.linearRampToValueAtTime === "function") {
      const teraz = ttsAudioContext.currentTime;

      if (typeof parametr.cancelScheduledValues === "function") {
        parametr.cancelScheduledValues(teraz);
      }

      if (typeof parametr.setValueAtTime === "function") {
        parametr.setValueAtTime(parametr.value, teraz);
      }

      parametr.linearRampToValueAtTime(wartosc, teraz + msRampy / 1000);
      return;
    }
  } catch (_) {}

  parametr.value = wartosc;
}

function sciszNaCzasMowy() {
  if (!ttsMasterGain) return;
  ustawGlosnoscTts(SCISZENIE_PODCZAS_MOWY, SCISZENIE_MS);
  diagnostykaTts("sciszenie", { poziom: SCISZENIE_PODCZAS_MOWY });
}

function przywrocGlosnoscTts(powod) {
  if (!ttsMasterGain) return;
  ustawGlosnoscTts(1, SCISZENIE_MS);
  diagnostykaTts("glosnosc_przywrocona", { reason: powod });
}

// Tokeny wypowiedzi: małe litery, bez interpunkcji. Dzięki temu
// "Tak, tak, tak." daje trzy tokeny potaknięć, a nie jedną frazę.
function slowaWypowiedzi(tekst) {
  return String(tekst || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter(function (slowo) { return slowo !== ""; });
}

function klasyfikujWypowiedz(tekst) {
  const slowa = slowaWypowiedzi(tekst);

  if (!slowa.length) {
    return { decyzja: "potakniecie", regula: "pusta" };
  }

  for (let i = 0; i < slowa.length; i++) {
    if (SLOWA_ZATRZYMANIA.indexOf(slowa[i]) !== -1) {
      return { decyzja: "zatrzymanie", regula: "slowo_zatrzymania" };
    }
  }

  const istotne = slowa.filter(function (slowo) {
    return POTAKNIECIA.indexOf(slowo) === -1;
  });

  if (istotne.length === 0) {
    return { decyzja: "potakniecie", regula: "same_potakniecia" };
  }

  if (istotne.length >= PROG_SLOW_ZDANIA) {
    return { decyzja: "zatrzymanie", regula: "trzy_slowa" };
  }

  // Jedno lub dwa słowa, które nie są potaknięciem, to nadal
  // prawdziwa wypowiedź — zignorowanie jej byłoby gorsze niż
  // przerwanie Buzza w połowie zdania.
  return { decyzja: "zatrzymanie", regula: "krotka_wypowiedz" };
}

function wyczyscProgZdania() {
  if (progZdaniaTimer) {
    clearTimeout(progZdaniaTimer);
    progZdaniaTimer = null;
  }
}

function zatrzymajWatchdogResponse() {
  if (watchdogResponse && watchdogResponse.timer) {
    clearTimeout(watchdogResponse.timer);
  }

  watchdogResponse = null;
}

// Przy wyłączonym create_response brak tego żądania oznacza ciszę
// Buzza do końca rozmowy, dlatego ponawiamy raz i logujemy.
function wyslijResponseCreate(powod) {
  wyslij({ type: "response.create" });
  diagnostykaTts("response_create", { reason: powod });
  zatrzymajWatchdogResponse();

  watchdogResponse = { ponowiono: false, timer: null };

  watchdogResponse.timer = setTimeout(function brakOdpowiedzi() {
    if (!aktywny || !watchdogResponse) return;

    if (watchdogResponse.ponowiono) {
      diagnostykaTts("response_create_brak", { reason: powod });
      watchdogResponse = null;
      return;
    }

    watchdogResponse.ponowiono = true;
    wyslij({ type: "response.create" });
    diagnostykaTts("response_create_ponowienie", { reason: powod });
    watchdogResponse.timer = setTimeout(brakOdpowiedzi, WATCHDOG_RESPONSE_MS);
  }, WATCHDOG_RESPONSE_MS);
}

function zatrzymajBuzza(regula, tekst) {
  diagnostykaTts("decyzja_zatrzymania", {
    decyzja: "zatrzymanie",
    regula: regula,
    transkrypcja: tekst || null
  });

  if (buzzMowi()) {
    przerwijTts("barge_in");
  }

  przywrocGlosnoscTts(regula);
  mowiAgent = false;
  widget("setState", "listening");
}

function obsluzPoczatekMowy() {
  status("rozmówca zaczął mówić");

  if (!recznieSterujemyTurami) {
    // Serwer sam przerywa odpowiedź — zachowanie jak w produkcji.
    if (outputMode === "text") {
      przerwijTts("barge_in");
    }

    mowiAgent = false;
    widget("setState", "listening");
    return;
  }

  buzzMowilPrzyStarcie = outputMode === "text" && buzzMowi();

  if (!buzzMowilPrzyStarcie) {
    mowiAgent = false;
    widget("setState", "listening");
    return;
  }

  // Buzz mówi: ściszamy i czekamy. Decyzję podejmie próg czasu
  // albo transkrypcja — zależnie od tego, co przyjdzie pierwsze.
  sciszNaCzasMowy();
  wyczyscProgZdania();

  progZdaniaTimer = setTimeout(function () {
    progZdaniaTimer = null;

    if (!aktywny || !buzzMowi()) return;

    zatrzymajBuzza("czas_mowy", null);
  }, PROG_ZDANIA_MS);
}

function obsluzZamkniecieTury(zdarzenie) {
  if (!recznieSterujemyTurami) return;

  if (!buzzMowilPrzyStarcie) {
    // Zwykła wymiana: odpowiedź od razu, bez czekania na
    // transkrypcję, żeby nie dokładać opóźnienia.
    pozycjaDoDecyzji = null;
    wyslijResponseCreate("tura_bez_mowy_buzza");
    return;
  }

  pozycjaDoDecyzji = zdarzenie.item_id || null;
}

function obsluzDecyzjeZTranskrypcji(zdarzenie) {
  if (!recznieSterujemyTurami || !buzzMowilPrzyStarcie) return;

  const itemId = zdarzenie.item_id || null;

  if (pozycjaDoDecyzji && itemId && itemId !== pozycjaDoDecyzji) return;

  const tekst = zdarzenie.transcript || "";
  const ocena = klasyfikujWypowiedz(tekst);

  buzzMowilPrzyStarcie = false;
  pozycjaDoDecyzji = null;
  wyczyscProgZdania();

  if (ocena.decyzja === "zatrzymanie") {
    zatrzymajBuzza(ocena.regula, tekst);
    wyslijResponseCreate(ocena.regula);
    return;
  }

  // Samo potaknięcie: Buzz mówi dalej, a pozycja znika z historii,
  // żeby model nie odpowiadał na "mhm" przy następnej turze.
  diagnostykaTts("decyzja_zatrzymania", {
    decyzja: "potakniecie",
    regula: ocena.regula,
    transkrypcja: tekst
  });

  if (itemId) {
    wyslij({ type: "conversation.item.delete", item_id: itemId });
    diagnostykaTts("potakniecie_usuniete", { item_id: itemId });
  }

  przywrocGlosnoscTts("potakniecie");
}

function diagnostykaTts(type, dane = {}) {
  try {
    document.dispatchEvent(new CustomEvent("buzzwind:tts-diagnostic", {
      detail: { type, ...dane }
    }));
  } catch (_) {}
}

function widget(metoda) {
  const w = window.BuzzWidget;

  if (w && typeof w[metoda] === "function") {
    w[metoda].apply(
      w,
      Array.prototype.slice.call(arguments, 1)
    );
  }
}

const el = {
  start: null,
  stop: null,
  log: null,
};


// ============================================================
// WYPISYWANIE
// ============================================================

function wypisz(kto, tekst, klasa) {
  console.log("[" + kto + "] " + tekst);

  if (!el.log) {
    return;
  }

  const wiersz = document.createElement("div");
  wiersz.className = "wiersz " + (klasa || "");
  wiersz.textContent = kto + ": " + tekst;

  el.log.appendChild(wiersz);
  el.log.scrollTop = el.log.scrollHeight;
}

function blad(tekst) {
  console.error("[błąd] " + tekst);

  if (!el.log) {
    return;
  }

  const wiersz = document.createElement("div");
  wiersz.className = "wiersz blad";
  wiersz.textContent = "Błąd: " + tekst;

  el.log.appendChild(wiersz);
  el.log.scrollTop = el.log.scrollHeight;
}

function status(tekst) {
  wypisz("status", tekst, "status");
}


// ============================================================
// KOMUNIKATY BŁĘDÓW
// ============================================================

function komunikatMikrofonu(err) {
  const nazwa = err && err.name ? err.name : "";

  if (nazwa === "NotAllowedError" || nazwa === "PermissionDeniedError") {
    return (
      "Brak zgody na dostęp do mikrofonu. " +
      "Zezwól na mikrofon w ustawieniach przeglądarki i spróbuj ponownie."
    );
  }

  if (nazwa === "NotFoundError" || nazwa === "DevicesNotFoundError") {
    return (
      "Nie znaleziono mikrofonu w systemie. " +
      "Podłącz mikrofon i odśwież stronę."
    );
  }

  if (nazwa === "NotReadableError" || nazwa === "TrackStartError") {
    return (
      "Mikrofon jest zajęty przez inny program. " +
      "Zamknij pozostałe aplikacje używające mikrofonu."
    );
  }

  if (nazwa === "OverconstrainedError") {
    return "Mikrofon nie obsługuje wymaganych ustawień dźwięku.";
  }

  if (nazwa === "SecurityError") {
    return "Przeglądarka zablokowała mikrofon. Strona musi działać po HTTPS.";
  }

  return "Nie udało się uruchomić mikrofonu.";
}

function komunikatHttp(kod) {
  if (kod === 403) {
    return (
      "Backend odrzucił źródło żądania (403). " +
      "Widget musi działać na buzzwind.ai — otwarcie pliku z dysku " +
      "wysyła Origin: null, którego backend nie akceptuje."
    );
  }

  if (kod === 422) {
    return "Dane zgłoszenia nie przeszły walidacji (422).";
  }

  if (kod === 429) {
    return "Zbyt wiele żądań (429). Odczekaj chwilę i spróbuj ponownie.";
  }

  if (kod === 502) {
    return "Usługa pośrednicząca zwróciła błąd (502).";
  }

  if (kod === 503) {
    return "Usługa jest chwilowo niedostępna (503).";
  }

  if (kod === 504) {
    return "Przekroczono czas oczekiwania na odpowiedź (504).";
  }

  return "Serwer zwrócił błąd " + kod + ".";
}


// ============================================================
// KROK 1 — KLUCZ EFEMERYCZNY Z BACKENDU
// ============================================================

async function pobierzKlucz() {
  let odpowiedz;

  try {
    odpowiedz = await fetch(SESJA_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sekcja: SEKCJA, wariant: WARIANT }),
    });
  } catch (err) {
    // Brak sieci, blokada CORS albo niedostępny serwer.
    throw new Error(
      "Nie udało się połączyć z " + BACKEND + ". " +
        "Sprawdź połączenie z internetem."
    );
  }

  if (!odpowiedz.ok) {
    throw new Error(komunikatHttp(odpowiedz.status));
  }

  const dane = await odpowiedz.json();

  // Interfejs GA zwraca klucz w polu value.
  // client_secret.value zostaje jako zabezpieczenie.
  const klucz =
    dane.value || (dane.client_secret && dane.client_secret.value);

  if (!klucz) {
    throw new Error("Backend nie zwrócił klucza sesji.");
  }

  const tryby =
    dane.session && Array.isArray(dane.session.output_modalities)
      ? dane.session.output_modalities
      : [];

  // Brak pola albo nieznana wartość zachowuje dotychczasowy tryb audio.
  outputMode =
    tryby.indexOf("text") !== -1 && tryby.indexOf("audio") === -1
      ? "text"
      : "audio";

  // OpenAI odbija całą konfigurację sesji, więc czytamy stan
  // faktyczny, a nie to, o co prosiliśmy.
  const detekcja =
    dane.session && dane.session.audio && dane.session.audio.input
      ? dane.session.audio.input.turn_detection
      : null;

  recznieSterujemyTurami = !!(
    detekcja && detekcja.create_response === false
  );

  diagnostykaTts("sterowanie_turami", {
    reczne: recznieSterujemyTurami
  });

  const bw = dane && dane.buzzwind;

  transkrypt = (bw && bw.rozmowa_id && bw.token)
    ? { id: bw.rozmowa_id, token: bw.token, nr: 0 }
    : null;

  status("tryb odpowiedzi OpenAI: " + outputMode);

  return klucz;
}


// ============================================================
// ZAPIS TRANSKRYPTU
//
// Fire-and-forget: zapis nigdy nie przerywa rozmowy i nigdy nie
// loguje tresci wypowiedzi. keepalive pozwala dokonczyc zadanie
// po zamknieciu karty.
// ============================================================

function zapiszWpis(rola, tekst) {
  if (!transkrypt) {
    return;
  }

  const tresc = typeof tekst === "string" ? tekst.trim() : "";

  if (!tresc) {
    return;
  }

  const nr = ++transkrypt.nr;

  fetch(TRANSKRYPT_WPIS_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    keepalive: true,
    cache: "no-store",
    body: JSON.stringify({
      rozmowa_id: transkrypt.id,
      token: transkrypt.token,
      nr: nr,
      rola: rola,
      tekst: tresc,
      czas_klienta_ms: Date.now(),
    }),
  }).catch(function () {});
}

function zglosKoniec(powod) {
  if (!transkrypt) {
    return;
  }

  // Zerujemy stan PRZED wyslaniem, zeby drugie wywolanie nic nie
  // wyslalo — pierwszy powod zakonczenia jest tym wlasciwym.
  const rozmowaId = transkrypt.id;
  const token = transkrypt.token;

  transkrypt = null;

  fetch(TRANSKRYPT_KONIEC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    keepalive: true,
    cache: "no-store",
    body: JSON.stringify({
      rozmowa_id: rozmowaId,
      token: token,
      powod: powod,
    }),
  }).catch(function () {});
}


// Które ustawienia przeglądarka faktycznie zastosowała.
// Deklaracja w getUserMedia to prośba, nie gwarancja.
function pokazUstawieniaMikrofonu() {
  const sciezka = mikrofon.getAudioTracks()[0];

  if (!sciezka || !sciezka.getSettings) {
    status("mikrofon: przeglądarka nie udostępnia getSettings()");
    return;
  }

  const ustawienia = sciezka.getSettings();

  function opisz(nazwa) {
    const wartosc = ustawienia[nazwa];

    return nazwa + "=" +
      (wartosc === undefined ? "nieraportowane" : String(wartosc));
  }

  status(
    "mikrofon \"" + (sciezka.label || "bez nazwy") + "\": " +
      opisz("echoCancellation") + ", " +
      opisz("noiseSuppression") + ", " +
      opisz("autoGainControl")
  );
}


// ============================================================
// KROK 2 — POŁĄCZENIE WEBRTC
// ============================================================

async function polacz(klucz) {
  pc = new RTCPeerConnection();

  // Odtwarzanie głosu agenta.
  audio = document.createElement("audio");
  audio.autoplay = true;

  pc.ontrack = function (zdarzenie) {
    if (outputMode === "text") {
      return;
    }

    audio.srcObject = zdarzenie.streams[0];
  };

  // Ścieżka mikrofonu w stronę OpenAI.
  pc.addTrack(mikrofon.getTracks()[0], mikrofon);

  // Zerwane połączenie.
  pc.onconnectionstatechange = function () {
    if (!aktywny) {
      return;
    }

    if (pc.connectionState === "failed") {
      blad("Połączenie głosowe zostało zerwane. Naciśnij Start ponownie.");
      zatrzymaj("polaczenie");
      widget(
        "setError",
        "Połączenie głosowe zostało zerwane."
      );
    }

    if (pc.connectionState === "disconnected") {
      status("Połączenie niestabilne — próba odzyskania.");
    }
  };

  // Kanał zdarzeń.
  dc = pc.createDataChannel(KANAL_ZDARZEN);
  dc.onopen = poOtwarciuKanalu;
  dc.onmessage = odbierzZdarzenie;

  dc.onerror = function () {
    blad("Błąd kanału zdarzeń.");
  };

  dc.onclose = function () {
    if (aktywny) {
      blad("Kanał zdarzeń został zamknięty.");
      zatrzymaj("polaczenie");
    }
  };

  const oferta = await pc.createOffer();
  await pc.setLocalDescription(oferta);

  let odpowiedzSdp;

  try {
    odpowiedzSdp = await fetch(OPENAI_SDP_URL, {
      method: "POST",
      body: oferta.sdp,
      headers: {
        Authorization: "Bearer " + klucz,
        "Content-Type": "application/sdp",
      },
    });
  } catch (err) {
    throw new Error("Nie udało się połączyć z usługą głosową OpenAI.");
  }

  if (!odpowiedzSdp.ok) {
    throw new Error(
      "Usługa głosowa odrzuciła połączenie (" + odpowiedzSdp.status + ")."
    );
  }

  await pc.setRemoteDescription({
    type: "answer",
    sdp: await odpowiedzSdp.text(),
  });
}


// ============================================================
// KROK 3 — ZDARZENIA
// ============================================================

function ustawStanTts(stan, dane = {}) {
  ttsSocketState = stan;
  diagnostykaTts("websocket_state", { state: stan, ...dane });
}

function poprawnaKonfiguracjaTts(dane) {
  return dane && ["token", "voice_id", "model_id", "language_code", "output_format"]
    .every(function (pole) {
      return typeof dane[pole] === "string" && dane[pole].trim() !== "";
    });
}

async function pobierzTokenTts() {
  if (ttsTokenPromise) return ttsTokenPromise;
  const kontroler = new AbortController();
  ttsTokenAbortController = kontroler;
  ustawStanTts("fetching");
  diagnostykaTts("token_fetching");
  let obietnica;
  obietnica = fetch(TTS_TOKEN_URL, {
    method: "POST",
    cache: "no-store",
    signal: kontroler.signal
  }).then(async function (odpowiedz) {
    if (!odpowiedz.ok) throw new Error("token_http");
    const dane = await odpowiedz.json();
    if (!poprawnaKonfiguracjaTts(dane)) throw new Error("token_invalid");
    if (kontroler.signal.aborted || ttsTokenAbortController !== kontroler) {
      dane.token = "";
      throw new Error("token_stale");
    }
    ttsTokenConfig = dane;
    diagnostykaTts("token_ready", {
      token_present: true,
      token_length: dane.token.length,
      voice_id: dane.voice_id,
      model_id: dane.model_id,
      language_code: dane.language_code,
      output_format: dane.output_format
    });
    return dane;
  }).catch(function (err) {
    if (ttsTokenAbortController === kontroler) {
      ustawStanTts("error");
    }
    diagnostykaTts("token_error", {
      reason: err && err.name === "AbortError" ? "aborted" : "unavailable"
    });
    throw err;
  }).finally(function () {
    if (ttsTokenPromise === obietnica) ttsTokenPromise = null;
    if (ttsTokenAbortController === kontroler) ttsTokenAbortController = null;
  });
  ttsTokenPromise = obietnica;
  return ttsTokenPromise;
}

async function przygotujAudioContextTts() {
  if (outputMode !== "text" || ttsAudioContext) return;
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) {
    diagnostykaTts("audio_context_error", { reason: "unsupported" });
    diagnostykaTts("tts_playback_error", { reason: "audio_context_unsupported" });
    throw new Error("Przeglądarka nie obsługuje odtwarzania dźwięku agenta.");
  }
  try {
    ttsAudioContext = new AudioContextClass();
    ttsNextAudioTime = ttsAudioContext.currentTime;
    diagnostykaTts("audio_context_state", { state: ttsAudioContext.state });
    if (ttsAudioContext.state === "suspended") {
      await ttsAudioContext.resume();
      diagnostykaTts("audio_context_state", { state: ttsAudioContext.state });
    }
    if (ttsAudioContext.state !== "running") {
      throw new Error("Kontekst audio nie został uruchomiony przez przeglądarkę.");
    }
    diagnostykaTts("audio_context_ready", { sample_rate: TTS_SAMPLE_RATE });

    // Lancuch: zrodla -> masterGain -> ttsAnalyser -> wyjscie.
    // masterGain sluzy sciszaniu na czas mowy rozmowcy, a analizator
    // wizualizacji i pomiarowi AEC — dlatego oba powstaja zawsze,
    // nie tylko gdy strona ma widget.
    ttsMasterGain = ttsAudioContext.createGain();
    ttsMasterGain.gain.value = 1;

    if (ttsAnalyser === null) {
      ttsAnalyser = ttsAudioContext.createAnalyser();
      ttsAnalyser.fftSize = 512;
    }

    ttsMasterGain.connect(ttsAnalyser);
    ttsWyjscie = ttsAnalyser;

    await podlaczWyjscieTts();
  } catch (err) {
    ttsAudioContext = null;
    diagnostykaTts("audio_context_error", { reason: "create_failed" });
    diagnostykaTts("tts_playback_error", { reason: "audio_context_not_running" });
    throw err;
  }
}

async function podlaczWyjscieTts() {
  try {
    await zestawPetleEcha();
    petlaEchaDziala = true;
    diagnostykaTts("echo_loop_ready", {});
  } catch (err) {
    zamknijPetleEcha();
    petlaEchaDziala = false;

    // Bez petli wracamy do bezposredniego wyjscia i do polduplexu.
    // Rozmowa musi dzialac dalej, tak jak przed ta zmiana.
    try {
      ttsWyjscie.connect(ttsAudioContext.destination);
    } catch (_) {}

    diagnostykaTts("echo_loop_failed", {
      reason: (err && err.message) || "nieznany"
    });
  }
}

async function zestawPetleEcha() {
  if (!window.RTCPeerConnection) {
    throw new Error("brak_rtcpeerconnection");
  }

  if (typeof ttsAudioContext.createMediaStreamDestination !== "function") {
    throw new Error("brak_mediastreamdestination");
  }

  petlaDest = ttsAudioContext.createMediaStreamDestination();
  ttsWyjscie.connect(petlaDest);

  // Element odtwarzajacy musi istniec przed negocjacja, bo ontrack
  // moze wejsc natychmiast po setRemoteDescription.
  petlaAudio = document.createElement("audio");
  petlaAudio.autoplay = true;

  petlaA = new RTCPeerConnection();
  petlaB = new RTCPeerConnection();

  petlaA.onicecandidate = function (zdarzenie) {
    if (zdarzenie.candidate && petlaB) {
      petlaB.addIceCandidate(zdarzenie.candidate);
    }
  };

  petlaB.onicecandidate = function (zdarzenie) {
    if (zdarzenie.candidate && petlaA) {
      petlaA.addIceCandidate(zdarzenie.candidate);
    }
  };

  petlaB.ontrack = function (zdarzenie) {
    petlaAudio.srcObject = zdarzenie.streams[0];

    const odtworzenie = petlaAudio.play();

    if (odtworzenie && typeof odtworzenie.catch === "function") {
      odtworzenie.catch(function () {
        diagnostykaTts("echo_loop_play_blocked", {});
      });
    }
  };

  petlaDest.stream.getAudioTracks().forEach(function (sciezka) {
    petlaA.addTrack(sciezka, petlaDest.stream);
  });

  const oferta = await petlaA.createOffer();
  await petlaA.setLocalDescription(oferta);
  await petlaB.setRemoteDescription(oferta);

  const odpowiedz = await petlaB.createAnswer();
  await petlaB.setLocalDescription(odpowiedz);
  await petlaA.setRemoteDescription(odpowiedz);
}

function zamknijPetleEcha() {
  [petlaA, petlaB].forEach(function (polaczenie) {
    if (!polaczenie) return;
    polaczenie.onicecandidate = null;
    polaczenie.ontrack = null;
    try { polaczenie.close(); } catch (_) {}
  });

  if (petlaAudio) {
    petlaAudio.srcObject = null;
    petlaAudio = null;
  }

  petlaA = null;
  petlaB = null;
  petlaDest = null;
}

// Osobne liczenie RMS od tego w wizualizacji: tam bufor jest
// wspoldzielony miedzy ramkami rAF, tutaj pomiar idzie rzadko
// i zyje tylko przez pierwsza wypowiedz.
function rmsAnalizatora(analyser) {
  if (!analyser) return 0;

  const bufor = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(bufor);

  let suma = 0;

  for (let i = 0; i < bufor.length; i++) {
    const wartosc = (bufor[i] - 128) / 128;
    suma += wartosc * wartosc;
  }

  return Math.sqrt(suma / bufor.length);
}

// Pomiar przy pierwszej wypowiedzi Buzza: jesli przy milczacym
// rozmowcy mikrofon slyszy glosnik, AEC nie dziala i wracamy
// na polduplex. Mowa rozmowcy w trakcie pomiaru uniewaznia go.
function uruchomPomiarAec() {
  if (aecOceniony || aecTimer || !petlaEchaDziala) return;

  if (!micAnalyser) {
    aecOceniony = true;
    diagnostykaTts("aec_pomiar_niemozliwy", {
      reason: "brak_analizatora_mikrofonu"
    });
    return;
  }

  aecProbki = [];
  aecPomiarPrzerwany = false;

  aecTimer = setInterval(function () {
    if (!aktywny) {
      zakonczPomiarAec(null, "rozmowa_zakonczona");
      return;
    }

    if (aecPomiarPrzerwany) {
      zakonczPomiarAec(null, "mowa_rozmowcy");
      return;
    }

    if (!mowiAgent) return;

    aecProbki.push(rmsAnalizatora(micAnalyser));

    if (aecProbki.length >= AEC_PROBEK) {
      zakonczPomiarAec(aecProbki, null);
    }
  }, AEC_PROBKA_MS);
}

function zakonczPomiarAec(probki, powod) {
  if (aecTimer) {
    clearInterval(aecTimer);
    aecTimer = null;
  }

  if (!probki) {
    // Pomiar nierozstrzygniety. Nie wymuszamy polduplexu, ale
    // zapisujemy, ze petla nie zostala potwierdzona.
    aecOceniony = true;
    diagnostykaTts("aec_pomiar_niemozliwy", { reason: powod || "przerwany" });
    return;
  }

  aecOceniony = true;

  const szczyt = probki.reduce(function (a, b) {
    return Math.max(a, b);
  }, 0);

  const dziala = szczyt <= PROG_AEC_RMS;

  diagnostykaTts("aec_pomiar", {
    rms: Number(szczyt.toFixed(4)),
    prog: PROG_AEC_RMS,
    probek: probki.length,
    aec_dziala: dziala
  });

  if (!dziala) {
    polduplexWymuszony = true;
    diagnostykaTts("polduplex_wymuszony", {
      reason: "echo_w_mikrofonie",
      rms: Number(szczyt.toFixed(4))
    });
    wyciszNaCzasTts();
  }
}

function wyczyscKonfiguracjeTts() {
  if (ttsTokenConfig) ttsTokenConfig.token = "";
  ttsTokenConfig = null;
}

function obsluzZamkniecieSocketuTts(socket, kod) {
  if (ttsSocket !== socket) return;
  ttsSocket = null;
  ttsSocketPromise = null;
  ttsSocketReject = null;
  wyczyscKonfiguracjeTts();
  ustawStanTts("closed", { code: typeof kod === "number" ? kod : 0 });
  const konteksty = Array.from(ttsContexts.values());
  konteksty.forEach(function (kontekst) {
    kontekst.cancelled = true;
  });
  zatrzymajZrodlaTts();
  konteksty.forEach(function (kontekst) {
    zamknijKontekstTts(kontekst, "socket_closed");
  });
}

function otworzSocketTts(oczekiwanaGeneracja) {
  if (ttsSocket && ttsSocket.readyState === WebSocket.OPEN) {
    return Promise.resolve(ttsSocket);
  }
  if (ttsSocketPromise) return ttsSocketPromise;

  let obietnicaSocketu;
  obietnicaSocketu = (async function () {
    let konfiguracja = await pobierzTokenTts();
    if (outputMode !== "text" || ttsGeneration !== oczekiwanaGeneracja || !aktywny) {
      wyczyscKonfiguracjeTts();
      throw new Error("tts_stale");
    }
    let token = konfiguracja.token;
    const voiceId = konfiguracja.voice_id;
    const modelId = konfiguracja.model_id;
    const languageCode = konfiguracja.language_code;
    const outputFormat = konfiguracja.output_format;
    const parametry = new URLSearchParams({
      single_use_token: token,
      model_id: modelId,
      language_code: languageCode,
      output_format: outputFormat,
      inactivity_timeout: "180"
    });
    const adres = ELEVENLABS_TTS_URL + encodeURIComponent(voiceId) +
      "/multi-stream-input?" + parametry.toString();
    ustawStanTts("connecting", {
      domain: "api.elevenlabs.io",
      voice_id: voiceId,
      model_id: modelId,
      language_code: languageCode,
      output_format: outputFormat
    });
    const socket = new WebSocket(adres);
    ttsSocket = socket;
    token = "";
    konfiguracja = null;

    return new Promise(function (resolve, reject) {
      let otwarty = false;
      ttsSocketReject = reject;
      socket.onopen = function () {
        otwarty = true;
        ttsSocketReject = null;
        wyczyscKonfiguracjeTts();
        diagnostykaTts("tts_ws_open", { domain: "api.elevenlabs.io" });
        ustawStanTts("open", {
          domain: "api.elevenlabs.io",
          voice_id: voiceId,
          model_id: modelId,
          language_code: languageCode,
          output_format: outputFormat
        });
        resolve(socket);
      };
      socket.onmessage = obsluzWiadomoscTts;
      socket.onerror = function () {
        ustawStanTts("error");
        diagnostykaTts("websocket_error", { state: "error" });
        if (!otwarty) reject(new Error("tts_socket_error"));
      };
      socket.onclose = function (event) {
        obsluzZamkniecieSocketuTts(socket, event && event.code);
        if (!otwarty) reject(new Error("tts_socket_closed"));
      };
    });
  })().finally(function () {
    if (ttsSocketPromise === obietnicaSocketu) ttsSocketPromise = null;
  });
  ttsSocketPromise = obietnicaSocketu;
  return ttsSocketPromise;
}

function bezpiecznyContextId(responseId) {
  ttsContextCounter += 1;
  const rdzen = String(responseId || "response")
    .replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40) || "response";
  return (rdzen + "_" + ttsGeneration + "_" + ttsContextCounter).slice(0, 64);
}

function wyslijDoTts(dane) {
  if (!ttsSocket || ttsSocket.readyState !== WebSocket.OPEN) return false;
  try {
    ttsSocket.send(JSON.stringify(dane));
    return true;
  } catch (_) {
    diagnostykaTts("websocket_error", { state: "send_failed" });
    return false;
  }
}

function zamknijWejscieKontekstuTts(kontekst) {
  if (!kontekst || kontekst.cancelled || kontekst.closed || kontekst.inputClosed) {
    return false;
  }
  if (!wyslijDoTts({ context_id: kontekst.contextId, close_context: true })) {
    return false;
  }
  kontekst.inputClosed = true;
  return true;
}

function zamknijKontekstTts(kontekst, powod) {
  if (!kontekst || kontekst.closed) return;
  kontekst.closed = true;
  if (!kontekst.inputClosed) {
    wyslijDoTts({ context_id: kontekst.contextId, close_context: true });
    kontekst.inputClosed = true;
  }
  ttsContexts.delete(kontekst.contextId);
  if (ttsContextByResponse.get(kontekst.responseId) === kontekst.contextId) {
    ttsContextByResponse.delete(kontekst.responseId);
  }
  diagnostykaTts("context_closed", {
    context_id: kontekst.contextId,
    reason: powod,
    audio_chunks: kontekst.audioChunks,
    pcm_bytes: kontekst.totalBytes
  });
  if (ttsActiveUtterance &&
      ttsActiveUtterance.responseId === kontekst.responseId) {
    ttsActiveUtterance = null;
    void uruchomNastepnaSyntezeTts();
  }
}

function sprobujZamknacGotowyKontekstTts(kontekst) {
  if (kontekst && !kontekst.cancelled &&
      kontekst.isFinal && kontekst.pendingSources === 0) {
    zamknijKontekstTts(kontekst, "complete");
  }
}

function zakonczZrodloTts(rekord) {
  if (!rekord || rekord.finished) return;
  rekord.finished = true;
  ttsSources.delete(rekord);
  try { rekord.source.disconnect(); } catch (_) {}
  diagnostykaTts("audio_source_ended", {
    context_id: rekord.context ? rekord.context.contextId : "unknown"
  });
  if (rekord.context && rekord.context.pendingSources > 0) {
    rekord.context.pendingSources -= 1;
  }
  sprobujZamknacGotowyKontekstTts(rekord.context);
  if (
    aktywny &&
    ttsSources.size === 0 &&
    ttsUtteranceQueue.length === 0 &&
    !ttsActiveUtterance
  ) {
    mowiAgent = false;
    widget("setState", "listening");
    odciszPoTts();
  }
}

function dekodujPcmTts(audioBase64) {
  if (typeof audioBase64 !== "string" || audioBase64 === "") return null;
  try {
    const binarny = atob(audioBase64);
    if (!binarny.length || binarny.length % 2 !== 0) return null;
    const bajty = new Uint8Array(binarny.length);
    for (let i = 0; i < binarny.length; i++) bajty[i] = binarny.charCodeAt(i);
    const widok = new DataView(bajty.buffer, bajty.byteOffset, bajty.byteLength);
    const probki = new Float32Array(bajty.length / 2);
    for (let i = 0; i < probki.length; i++) {
      probki[i] = widok.getInt16(i * 2, true) / 32768;
    }
    return { samples: probki, bytes: bajty.length };
  } catch (_) {
    return null;
  }
}

function zaplanujAudioTts(kontekst, audioBase64) {
  if (!ttsAudioContext || kontekst.cancelled || kontekst.closed ||
      kontekst.generation !== ttsGeneration) {
    diagnostykaTts("audio_ignored", {
      context_id: kontekst.contextId, reason: "stale"
    });
    return;
  }
  const pcm = dekodujPcmTts(audioBase64);
  if (!pcm) {
    diagnostykaTts("audio_ignored", {
      context_id: kontekst.contextId, reason: "invalid_pcm"
    });
    return;
  }
  diagnostykaTts("tts_audio_chunk_received", {
    context_id: kontekst.contextId, pcm_bytes: pcm.bytes
  });
  let rekord = null;
  try {
    const bufor = ttsAudioContext.createBuffer(1, pcm.samples.length, TTS_SAMPLE_RATE);
    bufor.getChannelData(0).set(pcm.samples);
    const zrodlo = ttsAudioContext.createBufferSource();
    zrodlo.buffer = bufor;
    zrodlo.connect(
      ttsMasterGain || ttsAnalyser || ttsAudioContext.destination
    );
    const start = Math.max(ttsNextAudioTime,
      ttsAudioContext.currentTime + TTS_START_MARGIN);
    const koniec = start + bufor.duration;
    rekord = {
      source: zrodlo, context: kontekst, endTime: koniec, finished: false
    };
    kontekst.pendingSources += 1;
    kontekst.audioChunks += 1;
    kontekst.totalBytes += pcm.bytes;
    if (!kontekst.firstAudioAt) kontekst.firstAudioAt = performance.now();
    ttsSources.add(rekord);
    ttsNextAudioTime = koniec;
    zrodlo.onended = function () { zakonczZrodloTts(rekord); };
    diagnostykaTts("audio_buffer_queued", {
      context_id: kontekst.contextId,
      pcm_bytes: pcm.bytes,
      queue_length: ttsSources.size
    });
    zrodlo.start(start);
    diagnostykaTts("audio_source_started", {
      context_id: kontekst.contextId
    });
    mowiAgent = true;
    wyciszNaCzasTts();
    uruchomPomiarAec();
    widget("setState", "speaking");
    diagnostykaTts("audio_chunk", {
      context_id: kontekst.contextId,
      chunk: kontekst.audioChunks,
      pcm_bytes: pcm.bytes,
      total_pcm_bytes: kontekst.totalBytes,
      first_audio_ms: Math.max(0, Math.round(kontekst.firstAudioAt - kontekst.sentAt)),
      queue_length: ttsSources.size,
      scheduled_end: Number(koniec.toFixed(3))
    });
  } catch (_) {
    if (rekord) {
      zakonczZrodloTts(rekord);
    }
    diagnostykaTts("audio_ignored", {
      context_id: kontekst.contextId, reason: "playback_error"
    });
    diagnostykaTts("tts_playback_error", {
      context_id: kontekst.contextId, reason: "playback_error"
    });
  }
}

function obsluzWiadomoscTts(event) {
  let wiadomosc;
  try { wiadomosc = JSON.parse(event.data); }
  catch (_) {
    diagnostykaTts("message_ignored", { reason: "invalid_json" });
    return;
  }
  const contextId = typeof wiadomosc.contextId === "string" ? wiadomosc.contextId :
    (typeof wiadomosc.context_id === "string" ? wiadomosc.context_id : "");
  const kontekst = ttsContexts.get(contextId);
  if (!kontekst || kontekst.cancelled || kontekst.closed ||
      kontekst.generation !== ttsGeneration) {
    diagnostykaTts("audio_ignored", {
      context_id: contextId || "unknown", reason: "unknown_or_stale_context"
    });
    return;
  }
  if (typeof wiadomosc.audio === "string") {
    zaplanujAudioTts(kontekst, wiadomosc.audio);
  } else if (Object.prototype.hasOwnProperty.call(wiadomosc, "audio")) {
    diagnostykaTts("audio_ignored", {
      context_id: kontekst.contextId, reason: "invalid_audio"
    });
  }
  const isFinal = wiadomosc.isFinal ?? wiadomosc.is_final;
  if (isFinal === true) {
    kontekst.isFinal = true;
    diagnostykaTts("tts_context_final", {
      context_id: kontekst.contextId, pending_sources: kontekst.pendingSources
    });
    diagnostykaTts("context_final", {
      context_id: kontekst.contextId, pending_sources: kontekst.pendingSources
    });
    sprobujZamknacGotowyKontekstTts(kontekst);
  }
}

function zatrzymajZrodlaTts(filtr) {
  let zatrzymane = 0;
  Array.from(ttsSources).forEach(function (rekord) {
    if (filtr && !filtr(rekord)) return;
    zatrzymane += 1;
    try { rekord.source.stop(); } catch (_) {}
    zakonczZrodloTts(rekord);
  });
  if (ttsAudioContext) {
    const pozostale = Array.from(ttsSources).map(function (rekord) {
      return rekord.endTime;
    });
    ttsNextAudioTime = pozostale.length ?
      Math.max.apply(null, pozostale) : ttsAudioContext.currentTime;
  }
  return zatrzymane;
}

function anulujKontekstOdpowiedziTts(responseId, powod) {
  const contextId = ttsContextByResponse.get(responseId);
  const kontekst = contextId ? ttsContexts.get(contextId) : null;
  if (!kontekst) return false;
  kontekst.cancelled = true;
  zatrzymajZrodlaTts(function (rekord) { return rekord.context === kontekst; });
  zamknijKontekstTts(kontekst, powod || "cancelled");
  return true;
}

function przerwijTts(powod) {
  ttsGeneration += 1;
  const oczekujace = ttsUtteranceQueue.length;
  ttsUtteranceQueue.length = 0;
  const konteksty = Array.from(ttsContexts.values());
  konteksty.forEach(function (kontekst) {
    kontekst.cancelled = true;
    zamknijKontekstTts(kontekst, powod);
  });
  const zatrzymane = zatrzymajZrodlaTts();
  diagnostykaTts("barge_in", {
    reason: powod,
    stopped_sources: zatrzymane,
    contexts_closed: konteksty.length,
    pending_utterances_removed: oczekujace,
    generation: ttsGeneration
  });
}

function syntezujTekstTts(responseId, tekst) {
  if (outputMode !== "text" || !aktywny ||
      anulowaneOdpowiedziTekstowe.has(responseId) ||
      ttsSentResponses.has(responseId)) return;
  ttsSentResponses.add(responseId);
  ttsUtteranceQueue.push({
    responseId: responseId,
    tekst: tekstDoSyntezy(tekst),
    generation: ttsGeneration
  });
  diagnostykaTts("utterance_queued", {
    response_id: responseId,
    queue_length: ttsUtteranceQueue.length
  });
  void uruchomNastepnaSyntezeTts();
}

async function uruchomNastepnaSyntezeTts() {
  if (ttsActiveUtterance || !ttsUtteranceQueue.length || !aktywny) return;
  const wypowiedz = ttsUtteranceQueue.shift();
  ttsActiveUtterance = wypowiedz;
  const responseId = wypowiedz.responseId;
  const tekst = wypowiedz.tekst;
  const generacja = wypowiedz.generation;
  let kontekstUtworzony = false;
  if (generacja !== ttsGeneration ||
      anulowaneOdpowiedziTekstowe.has(responseId)) {
    ttsActiveUtterance = null;
    void uruchomNastepnaSyntezeTts();
    return;
  }
  try {
    if (!ttsAudioContext) return;
    const socket = await otworzSocketTts(generacja);
    if (!aktywny || outputMode !== "text" || generacja !== ttsGeneration ||
        anulowaneOdpowiedziTekstowe.has(responseId) || socket !== ttsSocket ||
        socket.readyState !== WebSocket.OPEN) {
      diagnostykaTts("context_skipped", { reason: "stale_response" });
      return;
    }
    const contextId = bezpiecznyContextId(responseId);
    const kontekst = {
      contextId: contextId, responseId: responseId, generation: generacja,
      cancelled: false, closed: false, inputClosed: false,
      isFinal: false, pendingSources: 0,
      audioChunks: 0, totalBytes: 0, sentAt: performance.now(), firstAudioAt: 0
    };
    kontekstUtworzony = true;
    ttsContexts.set(contextId, kontekst);
    ttsContextByResponse.set(responseId, contextId);
    diagnostykaTts("context_created", {
      context_id: contextId, response_id: responseId, text_length: tekst.length
    });
    const inicjalizacja = wyslijDoTts({ context_id: contextId, text: " " });
    const tresc = inicjalizacja && wyslijDoTts({
      context_id: contextId, text: tekst + " ", flush: true
    });
    const wejscieZamkniete = tresc && zamknijWejscieKontekstuTts(kontekst);
    if (!wejscieZamkniete) {
      zamknijKontekstTts(kontekst, "send_failed");
      return;
    }
    diagnostykaTts("context_sent", {
      context_id: contextId, text_length: tekst.length, flush: true
    });
  } catch (_) {
    diagnostykaTts("tts_error", { reason: "unavailable" });
  } finally {
    if (!kontekstUtworzony && ttsActiveUtterance === wypowiedz) {
      ttsActiveUtterance = null;
      void uruchomNastepnaSyntezeTts();
    }
  }
}

function zamknijTts() {
  ttsGeneration += 1;
  if (ttsTokenAbortController) {
    try { ttsTokenAbortController.abort(); } catch (_) {}
  }
  const konteksty = Array.from(ttsContexts.values());
  konteksty.forEach(function (kontekst) {
    kontekst.cancelled = true;
  });
  zatrzymajZrodlaTts();
  konteksty.forEach(function (kontekst) {
    zamknijKontekstTts(kontekst, "stop");
  });
  if (ttsSocket) {
    const socket = ttsSocket;
    ustawStanTts("closing");
    wyslijDoTts({ close_socket: true });
    if (ttsSocketReject) {
      ttsSocketReject(new Error("tts_stopped"));
      ttsSocketReject = null;
    }
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try { socket.close(); } catch (_) {}
    ttsSocket = null;
    diagnostykaTts("socket_stop", { state: "closed" });
  }
  if (ttsAudioContext) {
    const kontekstAudio = ttsAudioContext;
    ttsAudioContext = null;
    try {
      const zamkniecie = kontekstAudio.close();
      if (zamkniecie && typeof zamkniecie.catch === "function") {
        zamkniecie.catch(function () {});
      }
    } catch (_) {}
  }
  ttsContexts.clear();
  ttsContextByResponse.clear();
  ttsSentResponses.clear();
  ttsSources.clear();
  ttsUtteranceQueue.length = 0;
  ttsActiveUtterance = null;
  ttsSocketPromise = null;
  ttsSocketReject = null;
  ttsTokenPromise = null;
  ttsTokenAbortController = null;
  wyczyscKonfiguracjeTts();
  ttsNextAudioTime = 0;
  ttsSocketState = "absent";
}

function wyslij(zdarzenie) {
  if (dc && dc.readyState === "open") {
    dc.send(JSON.stringify(zdarzenie));
  }
}

function poOtwarciuKanalu() {
  status("Połączono. Możesz mówić.");
  mowiAgent = false;
  widget("setState", "listening");
}

function identyfikatorOdpowiedzi(zdarzenie) {
  if (zdarzenie.response_id) {
    return zdarzenie.response_id;
  }

  if (zdarzenie.response && zdarzenie.response.id) {
    return zdarzenie.response.id;
  }

  return "";
}

function kluczCzesciTekstu(zdarzenie) {
  const itemId = zdarzenie.item_id || "bez-item-id";
  const contentIndex =
    zdarzenie.content_index === undefined ? 0 : zdarzenie.content_index;

  return itemId + ":" + contentIndex;
}

function pobierzBuforTekstu(zdarzenie) {
  const responseId = identyfikatorOdpowiedzi(zdarzenie);

  if (!responseId ||
      zakonczoneOdpowiedziTekstowe.has(responseId) ||
      anulowaneOdpowiedziTekstowe.has(responseId)) {
    return null;
  }

  if (!buforyTekstu.has(responseId)) {
    buforyTekstu.set(responseId, {
      kolejnosc: [],
      czesci: new Map(),
    });
  }

  return {
    responseId: responseId,
    bufor: buforyTekstu.get(responseId),
  };
}

function dopiszFragmentTekstu(zdarzenie) {
  if (outputMode !== "text" || typeof zdarzenie.delta !== "string") {
    return;
  }

  const idOdpowiedzi = identyfikatorOdpowiedzi(zdarzenie);

  if (idOdpowiedzi && !czasyTekstu.has(idOdpowiedzi)) {
    czasyTekstu.set(idOdpowiedzi, performance.now());
  }

  const stan = pobierzBuforTekstu(zdarzenie);

  if (!stan) {
    return;
  }

  const klucz = kluczCzesciTekstu(zdarzenie);

  if (!stan.bufor.czesci.has(klucz)) {
    stan.bufor.kolejnosc.push(klucz);
    stan.bufor.czesci.set(klucz, "");
  }

  stan.bufor.czesci.set(
    klucz,
    stan.bufor.czesci.get(klucz) + zdarzenie.delta
  );
}

function tekstZBufora(bufor) {
  return bufor.kolejnosc.map(function (klucz) {
    return bufor.czesci.get(klucz) || "";
  }).join("");
}

function zmierzOpoznienieTekstu(responseId) {
  const pierwszaDelta = czasyTekstu.get(responseId);

  czasyTekstu.delete(responseId);

  if (!pierwszaDelta) return;

  diagnostykaTts("pomiar_tekstu", {
    response_id: responseId,
    pierwsza_delta_ms: turaZamknietaO
      ? Math.round(pierwszaDelta - turaZamknietaO)
      : null,
    generowanie_ms: Math.round(performance.now() - pierwszaDelta)
  });
}

function finalizujTekst(zdarzenie, tekst) {
  if (outputMode !== "text") {
    return false;
  }

  const responseId = identyfikatorOdpowiedzi(zdarzenie);

  if (!responseId ||
      zakonczoneOdpowiedziTekstowe.has(responseId) ||
      anulowaneOdpowiedziTekstowe.has(responseId)) {
    return false;
  }

  let gotowyTekst = typeof tekst === "string" ? tekst : "";
  const bufor = buforyTekstu.get(responseId);

  if (!gotowyTekst && bufor) {
    gotowyTekst = tekstZBufora(bufor);
  }

  gotowyTekst = gotowyTekst.trim();

  if (!gotowyTekst) {
    return false;
  }

  zakonczoneOdpowiedziTekstowe.add(responseId);
  buforyTekstu.delete(responseId);
  wypisz("agent", gotowyTekst, "agent");
  widget(
    "pushTranscript",
    "agent",
    gotowyTekst
  );
  // Przed synteza, zeby kolejnosc wpisow zgadzala sie z kolejnoscia
  // wypowiedzi. Zapisujemy tekst oryginalny — podmiana wymowy
  // z tekstDoSyntezy nie moze trafic do transkryptu.
  zapiszWpis("agent", gotowyTekst);
  zmierzOpoznienieTekstu(responseId);
  void syntezujTekstTts(responseId, gotowyTekst);

  return true;
}

function tekstZGotowejOdpowiedzi(wyjscie) {
  const fragmenty = [];

  for (let i = 0; i < wyjscie.length; i++) {
    const pozycja = wyjscie[i];

    if (pozycja.type !== "message" || !Array.isArray(pozycja.content)) {
      continue;
    }

    for (let j = 0; j < pozycja.content.length; j++) {
      const czesc = pozycja.content[j];

      if (czesc.type === "output_text" && typeof czesc.text === "string") {
        fragmenty.push(czesc.text);
      }
    }
  }

  return fragmenty.join("");
}

function odbierzZdarzenie(wiadomosc) {
  let zdarzenie;

  try {
    zdarzenie = JSON.parse(wiadomosc.data);
  } catch (err) {
    return;
  }

  switch (zdarzenie.type) {
    // --- mowa rozmówcy ---

    case "input_audio_buffer.speech_started":
      aecPomiarPrzerwany = true;
      obsluzPoczatekMowy();
      break;

    case "input_audio_buffer.speech_stopped":
      status("rozmówca skończył mówić");
      // Mowa krótsza niż próg: o zatrzymaniu zdecyduje dopiero
      // transkrypcja, więc ściszenie zostaje do tego czasu.
      wyczyscProgZdania();
      break;

    case "input_audio_buffer.committed":
      turaZamknietaO = performance.now();
      obsluzZamkniecieTury(zdarzenie);
      break;

    case "response.created":
      zatrzymajWatchdogResponse();
      break;

    case "conversation.item.input_audio_transcription.completed":
      obsluzDecyzjeZTranskrypcji(zdarzenie);
      wypisz("rozmówca", zdarzenie.transcript || "", "rozmowca");
      widget(
        "pushTranscript",
        "user",
        zdarzenie.transcript || ""
      );
      zapiszWpis("rozmowca", zdarzenie.transcript || "");
      break;

    // --- mowa agenta ---

    case "response.output_audio_transcript.done":
      wypisz("agent", zdarzenie.transcript || "", "agent");
      widget(
        "pushTranscript",
        "agent",
        zdarzenie.transcript || ""
      );
      // Tryb audio. finalizujTekst wychodzi przy outputMode !== "text",
      // wiec te dwie sciezki sa rozlaczne i wpis nie moze sie zdublowac.
      zapiszWpis("agent", zdarzenie.transcript || "");
      break;

    case "response.output_text.delta":
      dopiszFragmentTekstu(zdarzenie);
      break;

    case "response.output_text.done":
      finalizujTekst(zdarzenie, zdarzenie.text || "");
      break;

    // --- wywołania narzędzi ---

    case "response.done":
      obsluzOdpowiedz(zdarzenie);
      break;

    // --- błędy z serwera ---

    case "error":
      blad(
        (zdarzenie.error && zdarzenie.error.message) ||
          "Usługa głosowa zgłosiła błąd."
      );
      break;
  }
}

// response.done zawiera komplet danych wywołania funkcji.
function obsluzOdpowiedz(zdarzenie) {
  const wyjscie =
    zdarzenie.response && zdarzenie.response.output
      ? zdarzenie.response.output
      : [];

  const responseId = identyfikatorOdpowiedzi(zdarzenie);
  const stanOdpowiedzi =
    zdarzenie.response && zdarzenie.response.status
      ? zdarzenie.response.status
      : "completed";

  if (outputMode === "text" && responseId) {
    if (stanOdpowiedzi === "cancelled" ||
        stanOdpowiedzi === "failed" ||
        stanOdpowiedzi === "incomplete") {
      buforyTekstu.delete(responseId);
      anulowaneOdpowiedziTekstowe.add(responseId);
      anulujKontekstOdpowiedziTts(responseId, stanOdpowiedzi);
    } else {
      const gotowyTekst = tekstZGotowejOdpowiedzi(wyjscie);

      if (gotowyTekst) {
        finalizujTekst(zdarzenie, gotowyTekst);
      } else if (!zakonczoneOdpowiedziTekstowe.has(responseId)) {
        buforyTekstu.delete(responseId);
        zakonczoneOdpowiedziTekstowe.add(responseId);
      }
    }
  }

  for (let i = 0; i < wyjscie.length; i++) {
    const pozycja = wyjscie[i];

    if (pozycja.type !== "function_call") {
      continue;
    }

    if (pozycja.name !== NARZEDZIE) {
      continue;
    }

    if (obsluzoneWywolania.has(pozycja.call_id)) {
      continue;
    }

    obsluzoneWywolania.add(pozycja.call_id);

    wywolajNarzedzie(pozycja);
  }
}


// ============================================================
// KROK 4 — PEŁNY CYKL FUNCTION CALLING
// ============================================================

async function wywolajNarzedzie(wywolanie) {
  status("wywołanie narzędzia " + wywolanie.name);

  let wynik;

  try {
    const argumenty = JSON.parse(wywolanie.arguments || "{}");

    const odpowiedz = await fetch(NARZEDZIE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(argumenty),
    });

    const tresc = await odpowiedz.text();

    let dane;

    try {
      dane = JSON.parse(tresc);
    } catch (err) {
      dane = null;
    }

    if (odpowiedz.ok && dane) {
      wynik = dane;
    } else {
      // Błąd HTTP też wraca do modelu — agent ma o nim powiedzieć.
      wynik = {
        ok: false,
        status: "blad",
        kod: odpowiedz.status,
        message: komunikatHttp(odpowiedz.status),
      };

      blad(komunikatHttp(odpowiedz.status));
    }
  } catch (err) {
    wynik = {
      ok: false,
      status: "blad",
      message:
        "Nie udało się przekazać zgłoszenia — brak połączenia z serwerem.",
    };

    blad(wynik.message);
  }

  console.log("[narzędzie] wynik", wynik);

  // Wynik wraca do rozmowy z tym samym call_id.
  wyslij({
    type: "conversation.item.create",
    item: {
      type: "function_call_output",
      call_id: wywolanie.call_id,
      output: JSON.stringify(wynik),
    },
  });

  // Prosimy model o dokończenie wypowiedzi.
  wyslij({ type: "response.create" });
}


// ============================================================
// START I STOP
// ============================================================

function uruchomWizualizacje() {
  if (vizRaf) {
    return;
  }

  const bufA = ttsAnalyser
    ? new Uint8Array(ttsAnalyser.fftSize)
    : null;

  const bufM = micAnalyser
    ? new Uint8Array(micAnalyser.fftSize)
    : null;

  function rms(analyser, bufor) {
    if (!analyser || !bufor) {
      return 0;
    }

    analyser.getByteTimeDomainData(bufor);

    let suma = 0;

    for (let i = 0; i < bufor.length; i += 1) {
      const wartosc = (bufor[i] - 128) / 128;
      suma += wartosc * wartosc;
    }

    return Math.sqrt(suma / bufor.length);
  }

  function krok() {
    const poziom = mowiAgent
      ? rms(ttsAnalyser, bufA) * 1.6
      : rms(micAnalyser, bufM) * 3.2;

    widget("setLevel", Math.min(1, poziom));

    vizRaf = requestAnimationFrame(krok);
  }

  vizRaf = requestAnimationFrame(krok);
}

function zatrzymajWizualizacje() {
  if (vizRaf) {
    cancelAnimationFrame(vizRaf);
    vizRaf = null;
  }
}

async function uruchom() {
  if (aktywny) {
    return;
  }

  aktywny = true;
  ustawPrzyciski();
  widget("setState", "connecting");

  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(
        "Przeglądarka nie udostępnia mikrofonu. Wymagane jest połączenie HTTPS."
      );
    }

    status("proszę o dostęp do mikrofonu");

    try {
      // Przetwarzanie sygnału włączone jawnie. Bez tłumienia echa
      // głos agenta z głośników wraca do mikrofonu i VAD bierze go
      // za mowę rozmówcy, przerywając odpowiedź.
      mikrofon = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      throw new Error(komunikatMikrofonu(err));
    }

    pokazUstawieniaMikrofonu();
    zastosujStanMikrofonu();

    status("pobieram klucz sesji");

    const klucz = await pobierzKlucz();

    if (outputMode === "text") {
      await przygotujAudioContextTts();
    }

    if (ttsAudioContext && mikrofon) {
      try {
        micAnalyser = ttsAudioContext.createAnalyser();
        micAnalyser.fftSize = 512;

        ttsAudioContext
          .createMediaStreamSource(mikrofon)
          .connect(micAnalyser);
      } catch (_) {
        // Analizator jest opcjonalny dla wizualizacji, ale bez niego
        // nie da sie zmierzyc, czy AEC dziala. Blad nie moze
        // przerwac rozmowy.
      }

      if (window.BuzzWidget) {
        uruchomWizualizacje();
      }
    }

    status("łączę z usługą głosową");

    await polacz(klucz);
  } catch (err) {
    blad(err.message || String(err));
    zatrzymaj("blad");
    widget("setError", err.message || String(err));
  }
}

function zatrzymaj(powod) {
  aktywny = false;
  zamknijTts();
  zatrzymajWizualizacje();
  zakonczPomiarAec(null, "rozmowa_zakonczona");
  zamknijPetleEcha();
  wyczyscProgZdania();
  zatrzymajWatchdogResponse();
  recznieSterujemyTurami = false;
  buzzMowilPrzyStarcie = false;
  pozycjaDoDecyzji = null;
  czasyTekstu.clear();
  turaZamknietaO = 0;
  ttsMasterGain = null;
  ttsWyjscie = null;
  petlaEchaDziala = false;
  polduplexWymuszony = false;
  aecOceniony = false;
  aecProbki = [];
  ttsAnalyser = null;
  micAnalyser = null;
  mowiAgent = false;
  if (odciszenieTimer) { clearTimeout(odciszenieTimer); odciszenieTimer = null; }
  mikrofonWyciszonyPrzezTts = false;
  widget("setLevel", 0);

  if (dc) {
    dc.onclose = null;
    dc.close();
    dc = null;
  }

  if (pc) {
    pc.onconnectionstatechange = null;
    pc.close();
    pc = null;
  }

  if (mikrofon) {
    mikrofon.getTracks().forEach(function (sciezka) {
      sciezka.stop();
    });

    mikrofon = null;
  }

  if (audio) {
    audio.srcObject = null;
    audio = null;
  }

  obsluzoneWywolania.clear();
  buforyTekstu.clear();
  zakonczoneOdpowiedziTekstowe.clear();
  anulowaneOdpowiedziTekstowe.clear();
  outputMode = "audio";

  ustawPrzyciski();
  status("rozłączono");
  widget("setState", "closed");

  zglosKoniec(powod || "uzytkownik");
}

function ustawPrzyciski() {
  if (el.start) {
    el.start.disabled = aktywny;
  }

  if (el.stop) {
    el.stop.disabled = !aktywny;
  }
}


// ============================================================
// PODPIĘCIE DO STRONY
// ============================================================

// pagehide, nie beforeunload: beforeunload bywa pomijany na mobile
// i blokuje bfcache. keepalive w zglosKoniec domyka zadanie.
window.addEventListener("pagehide", function () {
  if (aktywny) {
    zglosKoniec("strona");
  }
});

document.addEventListener("DOMContentLoaded", function () {
  el.start = document.getElementById("agent-start");
  el.stop = document.getElementById("agent-stop");
  el.log = document.getElementById("agent-log");

  if (el.start) {
    el.start.addEventListener("click", uruchom);
  }

  if (el.stop) {
    el.stop.addEventListener("click", function () {
      zatrzymaj("uzytkownik");
    });
  }

  ustawPrzyciski();
});

window.BuzzAgent = {
  start: uruchom,

  stop: function (powod) {
    zatrzymaj(powod || "uzytkownik");
  },

  setMuted: function (wyciszony) {
    mikrofonWyciszonyRecznie = !!wyciszony;
    zastosujStanMikrofonu();
  }
};
