"use strict";

// ============================================================
// KONFIGURACJA
// ============================================================

// Adres backendu — jedyne miejsce do podmiany.
const BACKEND = "https://agent.buzzwind.ai";

// Sekcja strony. Backend dokleja ją do instrukcji agenta.
const SEKCJA = "start";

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

// Zapis fonetyczny wyłącznie dla syntezy mowy (polski głos ElevenLabs
// czyta "Buzzwind" po angielsku). Transkrypcja na ekranie zostaje bez zmian.
const PODMIANY_WYMOWY = [
  [/Buzzwind/gi, "Buzłind"]
];

function tekstDoSyntezy(tekst) {
  return PODMIANY_WYMOWY.reduce(function (wynik, para) {
    return wynik.replace(para[0], para[1]);
  }, tekst);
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
      // window.BW_SESJA ustawia tylko strona pokazowa (demo.html).
      body: JSON.stringify(Object.assign({ sekcja: SEKCJA }, window.BW_SESJA || {})),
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
    if (window.BuzzWidget && ttsAnalyser === null) {
      ttsAnalyser = ttsAudioContext.createAnalyser();
      ttsAnalyser.fftSize = 512;
      ttsAnalyser.connect(ttsAudioContext.destination);
    }
  } catch (err) {
    ttsAudioContext = null;
    diagnostykaTts("audio_context_error", { reason: "create_failed" });
    diagnostykaTts("tts_playback_error", { reason: "audio_context_not_running" });
    throw err;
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
      ttsAnalyser || ttsAudioContext.destination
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

// ------------------------------------------------------------
// POKAZ: dokończenie zapowiedzi
// Model głosowy bywa skłonny zapowiedzieć pytanie albo wyjaśnienie
// („dopytam o jedną rzecz”) i zamilknąć. Tylko na stronie pokazu
// (window.BW_SESJA ustawia demo.html): gdy wypowiedź coś zapowiada,
// a nie kończy się pytaniem, po response.done prosimy o dokończenie.
// Jedna próba na turę rozmówcy — bez ryzyka pętli. Produkcja bez zmian.
// ------------------------------------------------------------
// Czasownik zapowiedzi (1. os. czasu przyszłego) w OSTATNIM zdaniu.
// Granice słów przez \p{L}, bo \b w JS nie rozpoznaje polskich liter.
const ZAPOWIEDZ_BEZ_TRESCI =
  /(?<!\p{L})(dopytam|zapytam|opowiem|wyjaśnię|podpowiem|zawężę|doprecyzuję|powiem|zadam)(?!\p{L})/iu;
const POZEGNANIE =
  /(miłego dnia|do usłyszenia|do widzenia|dziękuję za rozmowę|powodzenia)/iu;
let pokazCzekaNaDokonczenie = false;
let pokazDokonczeniaWTurze = 0;

function pokazSprawdzZapowiedz(tekst) {
  if (!window.BW_SESJA || !window.BW_SESJA.demo) return;
  const ostatnieZdanie = tekst.trim().split(/(?<=[.!?])\s+/).pop() || "";
  if (ostatnieZdanie.includes("?") || !ZAPOWIEDZ_BEZ_TRESCI.test(ostatnieZdanie) ||
      POZEGNANIE.test(tekst)) return;
  if (pokazDokonczeniaWTurze >= 1) return;
  pokazCzekaNaDokonczenie = true;
}

function pokazDokonczJesliTrzeba(stanOdpowiedzi) {
  if (!pokazCzekaNaDokonczenie) return;
  pokazCzekaNaDokonczenie = false;
  if (stanOdpowiedzi !== "completed") return;
  pokazDokonczeniaWTurze += 1;
  console.log("[pokaz] dokończenie zapowiedzi");
  wyslij({
    type: "response.create",
    response: {
      instructions:
        "Twoja poprzednia wypowiedź coś zapowiedziała, ale tego nie zawierała. " +
        "Teraz od razu to powiedz: zapowiedziane wyjaśnienie w dwóch, trzech zdaniach " +
        "albo zapowiedziane pytanie. Nie przepraszaj, nie komentuj, nie zapowiadaj niczego.",
    },
  });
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
  void syntezujTekstTts(responseId, gotowyTekst);
  pokazSprawdzZapowiedz(gotowyTekst);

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
      if (outputMode === "text") {
        przerwijTts("barge_in");
      }
      status("rozmówca zaczął mówić");
      mowiAgent = false;
      widget("setState", "listening");
      break;

    case "input_audio_buffer.speech_stopped":
      status("rozmówca skończył mówić");
      break;

    case "conversation.item.input_audio_transcription.completed":
      wypisz("rozmówca", zdarzenie.transcript || "", "rozmowca");
      widget(
        "pushTranscript",
        "user",
        zdarzenie.transcript || ""
      );
      zapiszWpis("rozmowca", zdarzenie.transcript || "");
      pokazDokonczeniaWTurze = 0;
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

  pokazDokonczJesliTrzeba(stanOdpowiedzi);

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

    if (
      window.BuzzWidget &&
      ttsAudioContext &&
      mikrofon
    ) {
      try {
        micAnalyser = ttsAudioContext.createAnalyser();
        micAnalyser.fftSize = 512;

        ttsAudioContext
          .createMediaStreamSource(mikrofon)
          .connect(micAnalyser);
      } catch (_) {
        // Wizualizacja jest opcjonalna.
        // Błąd analizatora nie może przerwać rozmowy.
      }

      uruchomWizualizacje();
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
