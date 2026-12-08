"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const AGENT_PATH = path.resolve(__dirname, "../static/widget/agent.js");
const WIDGET_PATH = path.resolve(__dirname, "../static/widget/bw-agent-widget.js");
const AGENT_NOWY_PATH = path.resolve(
  __dirname,
  "../static/widget/agent-nowy.js",
);
const AGENT_CODE = fs.readFileSync(AGENT_PATH, "utf8");
const AGENT_NOWY_CODE = fs.readFileSync(AGENT_NOWY_PATH, "utf8");
const WIDGET_CODE = fs.readFileSync(WIDGET_PATH, "utf8");

// Wspolne API testowe. Wstrzykiwane za kodem widgetu, zeby testy
// mialy dostep do funkcji wewnetrznych bez eksportowania ich
// w kodzie produkcyjnym.
const API_TESTOWE = `
      ;globalThis.__agentWidgetTest = {
        async prepareAudio() {
          outputMode = "text";
          await przygotujAudioContextTts();
          return ttsAudioContext;
        },
        addContext(contextId) {
          const context = {
            contextId,
            responseId: "response-widget",
            generation: ttsGeneration,
            cancelled: false,
            closed: false,
            inputClosed: true,
            isFinal: false,
            pendingSources: 0,
            audioChunks: 0,
            totalBytes: 0,
            sentAt: 0,
            firstAudioAt: 0,
          };
          ttsContexts.set(contextId, context);
          ttsContextByResponse.set(context.responseId, contextId);
          return context;
        },
        receiveTts(message) {
          obsluzWiadomoscTts({ data: JSON.stringify(message) });
        },
        receiveRealtime(message) {
          odbierzZdarzenie({ data: JSON.stringify(message) });
        },
        finalText(text) {
          outputMode = "text";
          aktywny = false;
          return finalizujTekst({ response_id: "response-text" }, text);
        },
        openChannel() { if (dc && dc.onopen) dc.onopen(); },
        failConnection() {
          if (pc) {
            pc.connectionState = "failed";
            try { pc.onconnectionstatechange(); } catch (_) {}
          }
        },
        analysers() { return { tts: ttsAnalyser, mic: micAnalyser }; },
        rafActive() { return vizRaf !== null; },
        isActive() { return aktywny; },
        micUnmuteDelay() { return MIC_UNMUTE_DELAY_MS; },
        installTtsSocket() {
          ttsSocket = {
            readyState: WebSocket.OPEN,
            send(value) { __sentTts.push(JSON.parse(value)); },
          };
        },
        async emitAgentText(responseId, text) {
          outputMode = "text";
          aktywny = true;
          finalizujTekst({ response_id: responseId }, text);
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        },
      };
    `;

function utworzSrodowisko(options = {}) {
  const stany = [];
  const poziomy = [];
  const transkrypcje = [];
  const bledy = [];
  const zrodla = [];
  const analizatory = [];
  const mediaSources = [];
  const wzmocnienia = [];
  const strumienieWyjscia = [];
  const petle = [];
  const kanalWyslane = [];
  const diagnostyka = [];
  const wyslaneTts = [];
  const zadania = [];
  const winListeners = new Map();
  const BUZZWIND_DOMYSLNY = {
    rozmowa_id: "11111111-2222-4333-8444-555555555555",
    token: "a".repeat(64),
  };
  const rafCallbacks = new Map();
  const domListeners = new Map();
  const tracks = [{
    enabled: true,
    stopped: false,
    label: "mock microphone",
    stop() { this.stopped = true; },
    getSettings() { return {}; },
  }];
  const stream = {
    getTracks() { return tracks; },
    getAudioTracks() { return tracks; },
  };
  let rafCounter = 0;
  let getUserMediaCalls = 0;
  let dataChannel = null;
  let peerConnection = null;

  class AnalyserNodeMock {
    constructor() {
      this.fftSize = 0;
      this.connectedTo = null;
      // 128 to cisza w zapisie 8-bitowym. Testy pomiaru AEC podnoszą
      // poziom, żeby udać echo głośnika wracające do mikrofonu.
      this.poziom = 0;
      analizatory.push(this);
    }

    connect(destination) { this.connectedTo = destination; }
    ustawPoziom(wartosc) { this.poziom = wartosc; }
    getByteTimeDomainData(buffer) {
      buffer.fill(Math.round(128 + this.poziom * 127));
    }
  }

  class GainNodeMock {
    constructor() {
      this.connectedTo = null;
      this.gain = {
        value: 1,
        cancelScheduledValues() {},
        setValueAtTime(wartosc) { this.value = wartosc; },
        linearRampToValueAtTime(wartosc) { this.value = wartosc; },
      };
      wzmocnienia.push(this);
    }

    connect(destination) { this.connectedTo = destination; }
    disconnect() {}
  }

  class MediaStreamAudioDestinationNodeMock {
    constructor() {
      const sciezka = {
        enabled: true,
        kind: "audio",
        stop() {},
      };

      this.stream = {
        getAudioTracks() { return [sciezka]; },
        getTracks() { return [sciezka]; },
      };

      strumienieWyjscia.push(this);
    }
  }

  class AudioBufferMock {
    constructor(length, sampleRate) {
      this.duration = length / sampleRate;
      this.channel = new Float32Array(length);
    }

    getChannelData() { return this.channel; }
  }

  class AudioBufferSourceNodeMock {
    constructor() {
      this.buffer = null;
      this.connectedTo = null;
      this.started = false;
      this.stopped = false;
      this.onended = null;
      zrodla.push(this);
    }

    connect(destination) { this.connectedTo = destination; }
    disconnect() {}
    start() { this.started = true; }
    stop() { this.stopped = true; }
  }

  class MediaStreamAudioSourceNodeMock {
    constructor() {
      this.connectedTo = null;
      mediaSources.push(this);
    }

    connect(destination) { this.connectedTo = destination; }
  }

  class AudioContextMock {
    constructor() {
      this.state = "suspended";
      this.currentTime = 1;
      this.destination = { type: "destination" };
    }

    async resume() { this.state = "running"; }
    close() { this.state = "closed"; return Promise.resolve(); }
    createAnalyser() { return new AnalyserNodeMock(); }
    createBuffer(_channels, length, sampleRate) {
      return new AudioBufferMock(length, sampleRate);
    }
    createBufferSource() { return new AudioBufferSourceNodeMock(); }
    createGain() { return new GainNodeMock(); }
    createMediaStreamSource() { return new MediaStreamAudioSourceNodeMock(); }
  }

  if (options.bezMediaStreamDestination !== true) {
    AudioContextMock.prototype.createMediaStreamDestination = function () {
      return new MediaStreamAudioDestinationNodeMock();
    };
  }

  class WebSocketMock {
    constructor() { this.readyState = WebSocketMock.OPEN; }
    send() {}
    close() { this.readyState = 3; }
  }
  WebSocketMock.OPEN = 1;

  class RTCPeerConnectionMock {
    constructor() {
      this.connectionState = "new";
      this.onconnectionstatechange = null;
      this.onicecandidate = null;
      this.ontrack = null;
      this.sciezki = [];
      peerConnection = this;
      petle.push(this);
    }

    addIceCandidate() {}
    addTrack(sciezka) { this.sciezki.push(sciezka); }
    createDataChannel() {
      dataChannel = {
        readyState: "open",
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send(value) {
          // Kanalem leca wylacznie zdarzenia JSON, ale test nie moze
          // sie wywrocic, gdyby poszlo cos innego.
          try { kanalWyslane.push(JSON.parse(value)); } catch (_) {}
        },
        close() { this.readyState = "closed"; },
      };
      return dataChannel;
    }
    async createOffer() { return { sdp: "mock-offer" }; }
    async createAnswer() { return { sdp: "mock-answer" }; }
    async setLocalDescription() {}
    async setRemoteDescription() {
      // Druga strona pętli oddaje strumień tak, jak zrobiłaby to
      // przeglądarka po przyjęciu oferty.
      if (this.ontrack && strumienieWyjscia.length) {
        this.ontrack({
          streams: [strumienieWyjscia[strumienieWyjscia.length - 1].stream],
        });
      }
    }
    close() { this.connectionState = "closed"; }
  }

  const buzzWidget = options.withWidget === false ? undefined : {
    state: "idle",
    setState(state) { this.state = state; stany.push(state); },
    setLevel(level) { poziomy.push(level); },
    pushTranscript(role, text) { transkrypcje.push([role, text]); },
    setError(message) {
      bledy.push(message);
      this.setState("error");
    },
  };

  const sandbox = {
    AbortController,
    AudioContext: AudioContextMock,
    CustomEvent: class CustomEvent {
      constructor(type, init) { this.type = type; this.detail = init.detail; }
    },
    DataView,
    Float32Array,
    Map,
    Math,
    Promise,
    RTCPeerConnection: RTCPeerConnectionMock,
    Set,
    URLSearchParams,
    Uint8Array,
    WebSocket: WebSocketMock,
    atob(value) { return Buffer.from(value, "base64").toString("binary"); },
    cancelAnimationFrame(id) { rafCallbacks.delete(id); },
    clearInterval,
    clearTimeout,
    console: { log() {}, error() {} },
    document: {
      readyState: "loading",
      documentElement: {},
      addEventListener(type, callback) { domListeners.set(type, callback); },
      dispatchEvent(event) { diagnostyka.push(event.detail); },
      createElement(type) {
        if (type === "audio") {
          return {
            autoplay: false,
            srcObject: null,
            play() { return Promise.resolve(); },
          };
        }
        return {};
      },
      getElementById() { return null; },
      querySelectorAll() { return []; },
    },
    fetch: async function (url, opcje) {
      const value = String(url);

      // Body bywa surowym SDP (wymiana z OpenAI), nie tylko JSON-em,
      // dlatego parsowanie nie moze wywrocic zadania.
      let body = null;

      if (opcje && typeof opcje.body === "string") {
        try { body = JSON.parse(opcje.body); } catch (_) { body = null; }
      }

      zadania.push({ url: value, opcje: opcje || {}, body: body });

      if (value.includes("/api/session")) {
        const dane = {
          value: "mock-ephemeral-key",
          session: {
            output_modalities: ["text"],
            audio: {
              input: {
                turn_detection: {
                  type: "server_vad",
                  create_response: options.recznieTury === false,
                  interrupt_response: options.recznieTury === false,
                },
              },
            },
          },
        };

        if (options.buzzwind !== false) {
          dane.buzzwind = options.buzzwind || BUZZWIND_DOMYSLNY;
        }

        return { ok: true, json: async () => dane };
      }
      if (value.includes("/api/transkrypt/")) {
        return { ok: true, json: async () => ({ status: "zapisano" }) };
      }
      if (value.includes("api.openai.com")) {
        return { ok: true, text: async () => "mock-answer" };
      }
      throw new Error("Nieoczekiwane mockowane żądanie: " + value);
    },
    addEventListener(type, callback) { winListeners.set(type, callback); },
    getComputedStyle() { return { getPropertyValue() { return ""; } }; },
    navigator: {
      mediaDevices: {
        async getUserMedia() {
          getUserMediaCalls += 1;
          if (options.microphoneError) throw new Error("mock microphone error");
          return stream;
        },
      },
    },
    performance: { now() { return 100; } },
    requestAnimationFrame(callback) {
      rafCounter += 1;
      rafCallbacks.set(rafCounter, callback);
      return rafCounter;
    },
    setInterval,
    setTimeout,
  };
  sandbox.__sentTts = wyslaneTts;
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  if (buzzWidget) sandbox.BuzzWidget = buzzWidget;
  vm.createContext(sandbox);

  function zaladujWidget() {
    vm.runInContext(WIDGET_CODE, sandbox, { filename: "bw-agent-widget.js" });
  }

  function zaladujAgenta() {
    const api = API_TESTOWE;

    vm.runInContext(AGENT_CODE + api, sandbox, { filename: "agent.js" });
    return sandbox.__agentWidgetTest;
  }

  // Wersja testowa widgetu. Te same atrapy, dodatkowe wejscia do
  // mechanizmow, ktorych agent.js nie ma.
  function zaladujAgentaNowy() {
    const dodatki = `
      ;globalThis.__agentWidgetTest.liczby = liczbyNaSlowa;
      globalThis.__agentWidgetTest.syntezaDla = tekstDoSyntezy;
      globalThis.__agentWidgetTest.petlaDziala = function () {
        return petlaEchaDziala;
      };
      globalThis.__agentWidgetTest.polduplex = function () {
        return polduplexAktywny();
      };
      globalThis.__agentWidgetTest.polduplexWymuszony = function () {
        return polduplexWymuszony;
      };
      globalThis.__agentWidgetTest.glosnosc = function () {
        return ttsMasterGain ? ttsMasterGain.gain.value : null;
      };
      globalThis.__agentWidgetTest.aecOceniony = function () {
        return aecOceniony;
      };
      globalThis.__agentWidgetTest.progAec = function () {
        return { prog: PROG_AEC_RMS, probek: AEC_PROBEK, okres: AEC_PROBKA_MS };
      };
      globalThis.__agentWidgetTest.klasyfikuj = klasyfikujWypowiedz;
      globalThis.__agentWidgetTest.recznieTury = function () {
        return recznieSterujemyTurami;
      };
      globalThis.__agentWidgetTest.progZdania = function () {
        return PROG_ZDANIA_MS;
      };
      globalThis.__agentWidgetTest.watchdogMs = function () {
        return WATCHDOG_RESPONSE_MS;
      };
    `;

    vm.runInContext(
      AGENT_NOWY_CODE + API_TESTOWE + dodatki,
      sandbox,
      { filename: "agent-nowy.js" },
    );

    return sandbox.__agentWidgetTest;
  }

  return {
    sandbox,
    buzzWidget,
    stany,
    poziomy,
    transkrypcje,
    bledy,
    zrodla,
    analizatory,
    diagnostyka,
    kanal: () => kanalWyslane,
    mediaSources,
    wzmocnienia,
    strumienieWyjscia,
    petle,
    tracks,
    rafCallbacks,
    wyslaneTts,
    zadania,
    transkrypty: () => zadania.filter(function (z) {
      return z.url.includes("/api/transkrypt/");
    }),
    wpisy: () => zadania.filter(function (z) {
      return z.url.includes("/api/transkrypt/wpis");
    }),
    konce: () => zadania.filter(function (z) {
      return z.url.includes("/api/transkrypt/koniec");
    }),
    odpalWindow: (type) => {
      const callback = winListeners.get(type);

      if (!callback) {
        throw new Error("Brak listenera okna: " + type);
      }

      callback({ type });
    },
    zaladujWidget,
    zaladujAgenta,
    zaladujAgentaNowy,
    getUserMediaCalls: () => getUserMediaCalls,
    getDataChannel: () => dataChannel,
    getPeerConnection: () => peerConnection,
  };
}

test("agent ładuje się bez BuzzWidget i zachowuje bezpośrednią ścieżkę PCM", async () => {
  const env = utworzSrodowisko({ withWidget: false });
  const api = env.zaladujAgenta();
  assert.equal(env.sandbox.BuzzWidget, undefined);
  assert.equal(typeof env.sandbox.BuzzAgent.start, "function");
  assert.notEqual(env.sandbox.BuzzAgent.__preview, true);

  const audioContext = await api.prepareAudio();
  api.addContext("ctx-no-widget");
  const pcm = Buffer.from([0x00, 0x00]).toString("base64");
  api.receiveTts({ audio: pcm, isFinal: null, contextId: "ctx-no-widget" });

  assert.equal(env.analizatory.length, 0);
  assert.equal(env.zrodla[0].connectedTo, audioContext.destination);
});

test("widget otrzymuje stany, poziomy, transkrypcje i analizatory", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgenta();
  await env.sandbox.BuzzAgent.start();
  assert.equal(env.getUserMediaCalls(), 1);
  api.openChannel();

  const analysers = api.analysers();
  assert.ok(analysers.tts);
  assert.ok(analysers.mic);
  assert.equal(analysers.tts.connectedTo.type, "destination");
  assert.equal(api.rafActive(), true);

  api.addContext("ctx-widget");
  const pcm = Buffer.from([0x00, 0x00]).toString("base64");
  api.receiveTts({ audio: pcm, isFinal: null, contextId: "ctx-widget" });
  assert.equal(env.zrodla[0].connectedTo, analysers.tts);
  api.receiveTts({ audio: null, isFinal: true, contextId: "ctx-widget" });
  env.zrodla[0].onended();

  assert.deepEqual(env.stany.slice(0, 4), [
    "connecting", "listening", "speaking", "listening",
  ]);

  api.receiveRealtime({
    type: "conversation.item.input_audio_transcription.completed",
    transcript: "Dzień dobry",
  });
  assert.deepEqual(env.transkrypcje.at(-1), ["user", "Dzień dobry"]);

  api.finalText("Odpowiedź Buzza");
  assert.equal(
    env.transkrypcje.filter(([role, text]) =>
      role === "agent" && text === "Odpowiedź Buzza").length,
    1
  );

  env.sandbox.BuzzAgent.stop();
  assert.equal(env.poziomy.at(-1), 0);
  assert.equal(env.stany.at(-1), "closed");
  assert.equal(api.rafActive(), false);
  assert.equal(api.analysers().tts, null);
  assert.equal(api.analysers().mic, null);
});

test("ręczne wyciszenie i odciszenie działa poza mową agenta", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgenta();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  // Bez odtwarzania PCM flaga półdupleksu nie jest podniesiona,
  // więc ręczne wyciszenie steruje ścieżką w obie strony.
  assert.equal(env.tracks[0].enabled, true);
  env.sandbox.BuzzAgent.setMuted(true);
  assert.equal(env.tracks[0].enabled, false);
  env.sandbox.BuzzAgent.setMuted(false);
  assert.equal(env.tracks[0].enabled, true);

  env.sandbox.BuzzAgent.stop();
});

test("półdupleks: ręczne odciszenie nie działa podczas mowy agenta", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgenta();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  api.addContext("ctx-halfduplex");
  const pcm = Buffer.from([0x00, 0x00]).toString("base64");
  api.receiveTts({ audio: pcm, isFinal: null, contextId: "ctx-halfduplex" });

  // Start odtwarzania wycisza mikrofon, żeby echo z głośnika
  // nie uruchomiło VAD po stronie OpenAI.
  assert.equal(env.tracks[0].enabled, false);

  // Zachowanie celowe: w trakcie mowy agenta ręczne odciszenie
  // NIE włącza ścieżki. Półdupleks ma pierwszeństwo przed
  // życzeniem użytkownika, bo inaczej wraca pętla echa.
  env.sandbox.BuzzAgent.setMuted(false);
  assert.equal(env.tracks[0].enabled, false);

  // Koniec odtwarzania planuje odciszenie po MIC_UNMUTE_DELAY_MS.
  // Sesja musi pozostać aktywna, dlatego nie wołamy tu finalText,
  // które zeruje aktywny.
  api.receiveTts({ audio: null, isFinal: true, contextId: "ctx-halfduplex" });
  env.zrodla[0].onended();
  assert.equal(api.isActive(), true);

  // Zaraz po zakończeniu ścieżka jest nadal wyciszona — trwa
  // okno na wybrzmienie ogona echa.
  assert.equal(env.tracks[0].enabled, false);

  await new Promise(function (resolve) {
    setTimeout(resolve, api.micUnmuteDelay() + 100);
  });

  assert.equal(env.tracks[0].enabled, true);

  env.sandbox.BuzzAgent.stop();
});

test("nazwa firmy idzie do ElevenLabs fonetycznie, a na ekran w oryginale", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgenta();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();
  api.installTtsSocket();

  await api.emitAgentText("response-wymowa", "Tu Buzzwind, dzień dobry.");

  // Podmiana wymowy jest celowa: polski głos ElevenLabs czyta
  // "Buzzwind" po angielsku, więc do syntezy idzie zapis fonetyczny.
  const teksty = env.wyslaneTts
    .map(function (payload) { return payload.text; })
    .filter(function (text) { return typeof text === "string"; })
    .join("");

  assert.ok(teksty.includes("Buzłind"),
    "do ElevenLabs powinien pójść zapis fonetyczny");
  assert.ok(!teksty.includes("Buzzwind"),
    "oryginalna pisownia nie powinna trafić do syntezy");

  // Transkrypcja na ekranie zostaje bez zmian.
  const transkrypcja = env.transkrypcje.at(-1);
  assert.equal(transkrypcja[0], "agent");
  assert.ok(transkrypcja[1].includes("Buzzwind"),
    "na ekranie ma być oryginalna pisownia");
  assert.ok(!transkrypcja[1].includes("Buzłind"),
    "zapis fonetyczny nie może wyciec do transkrypcji");

  env.sandbox.BuzzAgent.stop();
});

test("wypowiedź rozmówcy leci jako wpis transkryptu", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgenta();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  api.receiveRealtime({
    type: "conversation.item.input_audio_transcription.completed",
    transcript: "Ile kosztuje wdrożenie?",
  });

  const wpisy = env.wpisy();
  assert.equal(wpisy.length, 1);

  const zadanie = wpisy[0];
  assert.equal(zadanie.opcje.method, "POST");
  assert.equal(zadanie.opcje.keepalive, true);
  assert.equal(zadanie.opcje.cache, "no-store");
  assert.equal(
    zadanie.opcje.headers["Content-Type"],
    "application/json"
  );

  assert.equal(zadanie.body.rola, "rozmowca");
  assert.equal(zadanie.body.nr, 1);
  assert.equal(zadanie.body.tekst, "Ile kosztuje wdrożenie?");
  assert.equal(
    zadanie.body.rozmowa_id,
    "11111111-2222-4333-8444-555555555555"
  );
  assert.equal(zadanie.body.token.length, 64);
  assert.equal(typeof zadanie.body.czas_klienta_ms, "number");
});

test("wpis agenta ma tekst oryginalny, a ElevenLabs zapis fonetyczny", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgenta();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();
  api.installTtsSocket();

  await api.emitAgentText("response-wymowa", "Tu Buzzwind, dzień dobry.");

  const wpisy = env.wpisy();
  assert.equal(wpisy.length, 1);
  assert.equal(wpisy[0].body.rola, "agent");

  // Do transkryptu idzie oryginał...
  assert.ok(wpisy[0].body.tekst.includes("Buzzwind"));
  assert.ok(!wpisy[0].body.tekst.includes("Buzłind"));

  // ...a do syntezy, w tym samym scenariuszu, zapis fonetyczny.
  const doSyntezy = env.wyslaneTts
    .map(function (payload) { return payload.text; })
    .filter(function (text) { return typeof text === "string"; })
    .join("");

  assert.ok(doSyntezy.includes("Buzłind"));
  assert.ok(!doSyntezy.includes("Buzzwind"));
});

test("kolejne wypowiedzi dostają rosnące numery", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgenta();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  ["Pierwsza", "Druga", "Trzecia"].forEach(function (tekst) {
    api.receiveRealtime({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: tekst,
    });
  });

  assert.deepEqual(
    env.wpisy().map(function (z) { return z.body.nr; }),
    [1, 2, 3]
  );
  assert.deepEqual(
    env.wpisy().map(function (z) { return z.body.tekst; }),
    ["Pierwsza", "Druga", "Trzecia"]
  );
});

test("bez bloku buzzwind nic nie leci na endpointy transkryptu", async () => {
  const env = utworzSrodowisko({ buzzwind: false });
  const api = env.zaladujAgenta();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  api.receiveRealtime({
    type: "conversation.item.input_audio_transcription.completed",
    transcript: "Cokolwiek.",
  });

  env.sandbox.BuzzAgent.stop();

  assert.equal(env.transkrypty().length, 0);
});

test("zatrzymanie zgłasza powód zakończenia dokładnie raz", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgenta();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  env.sandbox.BuzzAgent.stop("polaczenie");

  const konce = env.konce();
  assert.equal(konce.length, 1);
  assert.equal(konce[0].opcje.keepalive, true);
  assert.equal(konce[0].body.powod, "polaczenie");
  assert.equal(
    konce[0].body.rozmowa_id,
    "11111111-2222-4333-8444-555555555555"
  );

  // Drugie zatrzymanie nie wysyła już nic — pierwszy powód wygrywa.
  env.sandbox.BuzzAgent.stop("uzytkownik");

  assert.equal(env.konce().length, 1);
});

test("pagehide przy aktywnej sesji zgłasza koniec ze stroną", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgenta();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  assert.equal(api.isActive(), true);

  env.odpalWindow("pagehide");

  const konce = env.konce();
  assert.equal(konce.length, 1);
  assert.equal(konce[0].body.powod, "strona");
  assert.equal(konce[0].opcje.keepalive, true);
});

test("błąd uruchomienia kończy się stanem error, nie closed", async () => {
  const env = utworzSrodowisko({ microphoneError: true });
  env.zaladujAgenta();
  await env.sandbox.BuzzAgent.start();
  assert.equal(env.stany.at(-1), "error");
  assert.ok(env.bledy.length > 0);
});

test("awaria połączenia kończy się stanem error", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgenta();
  await env.sandbox.BuzzAgent.start();
  api.failConnection();
  assert.equal(env.stany.at(-1), "error");
  assert.equal(env.bledy.at(-1), "Połączenie głosowe zostało zerwane.");
});

test("obiekt demonstracyjny jest zastępowany przez jedno produkcyjne API", () => {
  const env = utworzSrodowisko();
  env.zaladujWidget();
  const preview = env.sandbox.BuzzAgent;
  assert.equal(preview.__preview, true);
  assert.equal(env.getUserMediaCalls(), 0);

  env.zaladujAgenta();
  assert.notEqual(env.sandbox.BuzzAgent, preview);
  assert.notEqual(env.sandbox.BuzzAgent.__preview, true);
  assert.equal(env.getUserMediaCalls(), 0);
  assert.equal((AGENT_CODE.match(/window\.BuzzAgent\s*=/g) || []).length, 1);
});

test("publiczny start wywołuje uruchom dokładnie raz", async () => {
  const env = utworzSrodowisko();
  env.zaladujAgenta();
  await env.sandbox.BuzzAgent.start();
  assert.equal(env.getUserMediaCalls(), 1);
});

test("kontrakty PCM, contextId, isFinal i barge-in pozostają obecne", () => {
  assert.match(AGENT_CODE, /\.contextId/);
  assert.match(AGENT_CODE, /\.context_id/);
  assert.match(AGENT_CODE, /\.isFinal/);
  assert.match(AGENT_CODE, /\.is_final/);
  assert.match(AGENT_CODE, /getInt16\(i \* 2, true\) \/ 32768/);
  assert.match(AGENT_CODE, /input_audio_buffer\.speech_started/);
  assert.match(AGENT_CODE, /przerwijTts\("barge_in"\)/);
  assert.match(AGENT_CODE, /ttsUtteranceQueue/);
});

// ============================================================
// WERSJA TESTOWA WIDGETU — liczby słowami
// ============================================================

test("liczbyNaSlowa: kwoty z odmianą złotego", () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();

  assert.equal(api.liczby("1 zł"), "jeden złoty");
  assert.equal(api.liczby("2 zł"), "dwa złote");
  assert.equal(api.liczby("5 zł"), "pięć złotych");
  assert.equal(api.liczby("22 zł"), "dwadzieścia dwa złote");
  assert.equal(api.liczby("112 zł"), "sto dwanaście złotych");
  assert.equal(api.liczby("1000 zł"), "tysiąc złotych");

  // Separator tysięcy: zwykła spacja i twarda spacja.
  assert.equal(
    api.liczby("2 490 zł netto"),
    "dwa tysiące czterysta dziewięćdziesiąt złotych netto",
  );
  assert.equal(
    api.liczby("2 490 zł netto"),
    "dwa tysiące czterysta dziewięćdziesiąt złotych netto",
  );
  assert.equal(
    api.liczby("249 zł"),
    "dwieście czterdzieści dziewięć złotych",
  );
  assert.equal(
    api.liczby("1 490 zł netto"),
    "tysiąc czterysta dziewięćdziesiąt złotych netto",
  );
});

test("liczbyNaSlowa: procenty są nieodmienne", () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();

  assert.equal(api.liczby("23%"), "dwadzieścia trzy procent");
  assert.equal(api.liczby("5%"), "pięć procent");
  assert.equal(api.liczby("10 %"), "dziesięć procent");
  assert.equal(
    api.liczby("rabat 5% i 10%, nie 15%"),
    "rabat pięć procent i dziesięć procent, nie piętnaście procent",
  );
});

test("liczbyNaSlowa: liczby graniczne", () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();

  assert.equal(api.liczby("0"), "zero");
  assert.equal(api.liczby("1"), "jeden");
  assert.equal(api.liczby("2"), "dwa");
  assert.equal(api.liczby("5"), "pięć");
  assert.equal(api.liczby("21"), "dwadzieścia jeden");
  assert.equal(api.liczby("1000"), "tysiąc");
  assert.equal(
    api.liczby("999999"),
    "dziewięćset dziewięćdziesiąt dziewięć tysięcy " +
      "dziewięćset dziewięćdziesiąt dziewięć",
  );
});

test("liczbyNaSlowa: nazwy modeli i numery telefonu zostają cyframi", () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();

  // Kropka i łącznik przylegające do cyfry wykluczają dopasowanie,
  // więc wersja modelu nie jest czytana słowami.
  assert.equal(api.liczby("gpt-realtime-2.1"), "gpt-realtime-2.1");
  assert.equal(api.liczby("model gpt-4o-transcribe"), "model gpt-4o-transcribe");
  assert.equal(api.liczby("eleven_flash_v2_5"), "eleven_flash_v2_5");

  // Powyżej sześciu cyfr nie zamieniamy — numer telefonu ma zostać
  // numerem, a nie wypowiedzianą liczbą.
  assert.equal(api.liczby("telefon 123456789"), "telefon 123456789");
  assert.equal(api.liczby("1234567"), "1234567");
});

test("liczbyNaSlowa: tekst bez liczb wraca bez zmian", () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();

  const tekst = "Dzień dobry, jestem Buzz, wirtualny asystent Buzzwind.";
  assert.equal(api.liczby(tekst), tekst);
  assert.equal(api.liczby(""), "");
});

test("kwoty: na ekran cyfry, do ElevenLabs słowa", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();
  api.installTtsSocket();

  await api.emitAgentText(
    "response-kwota",
    "Wdrożenie od 2 490 zł netto, potem 490 zł netto miesięcznie.",
  );

  const teksty = env.wyslaneTts
    .map(function (payload) { return payload.text; })
    .filter(function (text) { return typeof text === "string"; })
    .join("");

  assert.ok(
    teksty.includes("dwa tysiące czterysta dziewięćdziesiąt złotych"),
    "do syntezy ma pójść zapis słowny",
  );
  assert.ok(!/\d/.test(teksty), "do syntezy nie może pójść żadna cyfra");

  // Transkrypcja na ekranie i zapis transkryptu zostają z cyframi.
  const transkrypcja = env.transkrypcje.at(-1);
  assert.equal(transkrypcja[0], "agent");
  assert.ok(transkrypcja[1].includes("2 490 zł"),
    "na ekranie ma być kwota cyframi");
  assert.ok(!transkrypcja[1].includes("dwa tysiące"),
    "zapis słowny nie może wyciec na ekran");

  const wpis = env.wpisy().at(-1);
  assert.ok(wpis.body.tekst.includes("2 490 zł"),
    "transkrypt ma trzymać cyfry");

  env.sandbox.BuzzAgent.stop();
});

test("podmiana wymowy nadal działa obok zamiany liczb", () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();

  assert.equal(
    api.syntezaDla("Buzzwind, 23% i 1 490 zł"),
    "Buzłind, dwadzieścia trzy procent i tysiąc czterysta " +
      "dziewięćdziesiąt złotych",
  );
});

// ============================================================
// WERSJA TESTOWA WIDGETU — pętla echa i pomiar AEC
// ============================================================

// Pomiar AEC konczy sie po AEC_PROBEK probkach, ale timery w Node
// potrafia dryfowac, wiec czekamy na wynik, nie na staly czas.
async function czekajNaPomiarAec(api) {
  const koniec = Date.now() + 5000;

  while (!api.aecOceniony() && Date.now() < koniec) {
    await new Promise(function (resolve) { setTimeout(resolve, 25); });
  }

  assert.equal(api.aecOceniony(), true, "pomiar AEC nie zakończył się");
}

async function odtworzFragmentTts(api, contextId) {
  api.addContext(contextId);
  api.receiveTts({
    audio: Buffer.from([0x00, 0x00]).toString("base64"),
    isFinal: null,
    contextId,
  });
}

test("pętla echa zestawiona: mikrofon zostaje otwarty w trakcie mowy Buzza", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  assert.equal(api.petlaDziala(), true, "pętla powinna się zestawić");
  assert.equal(api.polduplex(), false, "półdupleks ma być wyłączony");

  // Wyjście TTS idzie do strumienia pętli, nie wprost do głośnika —
  // tylko wtedy przeglądarka ma sygnał odniesienia do tłumienia echa.
  assert.equal(env.strumienieWyjscia.length, 1);
  assert.equal(
    api.analysers().tts.connectedTo,
    env.strumienieWyjscia[0],
    "analizator ma być podłączony do strumienia pętli",
  );

  // Ścieżka mikrofonu trafia na pierwsze połączenie pętli.
  assert.ok(env.petle.length >= 3,
    "dwa połączenia pętli plus połączenie z OpenAI");

  await odtworzFragmentTts(api, "ctx-petla");

  assert.equal(env.tracks[0].enabled, true,
    "przy działającej pętli mikrofon zostaje otwarty");

  const gotowa = env.diagnostyka.filter(function (d) {
    return d.type === "echo_loop_ready";
  });
  assert.equal(gotowa.length, 1);

  env.sandbox.BuzzAgent.stop();
});

test("pętla echa niedostępna: ścieżka zapasowa i półdupleks nadal obowiązuje", async () => {
  const env = utworzSrodowisko({ bezMediaStreamDestination: true });
  const api = env.zaladujAgentaNowy();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  assert.equal(api.petlaDziala(), false, "pętla nie mogła powstać");
  assert.equal(api.polduplex(), true, "półdupleks wchodzi jako zapas");

  // Ścieżka zapasowa: wyjście wprost do głośnika, żeby rozmowa
  // działała dalej, tak jak przed wprowadzeniem pętli.
  assert.equal(api.analysers().tts.connectedTo.type, "destination");

  const awaria = env.diagnostyka.filter(function (d) {
    return d.type === "echo_loop_failed";
  });
  assert.equal(awaria.length, 1);
  assert.equal(awaria[0].reason, "brak_mediastreamdestination");

  // Start odtwarzania wycisza mikrofon — bez pętli echo z głośnika
  // uruchomiłoby VAD po stronie OpenAI.
  await odtworzFragmentTts(api, "ctx-zapas");
  assert.equal(env.tracks[0].enabled, false);

  // Półdupleks ma pierwszeństwo przed ręcznym odciszeniem, dokładnie
  // jak w wersji produkcyjnej.
  env.sandbox.BuzzAgent.setMuted(false);
  assert.equal(env.tracks[0].enabled, false);

  // Koniec odtwarzania odcisza po MIC_UNMUTE_DELAY_MS.
  api.receiveTts({ audio: null, isFinal: true, contextId: "ctx-zapas" });
  env.zrodla[0].onended();
  assert.equal(api.isActive(), true);
  assert.equal(env.tracks[0].enabled, false);

  await new Promise(function (resolve) {
    setTimeout(resolve, api.micUnmuteDelay() + 100);
  });

  assert.equal(env.tracks[0].enabled, true);

  env.sandbox.BuzzAgent.stop();
});

test("pomiar AEC: echo w mikrofonie wymusza półdupleks", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  // Mikrofon słyszy głośnik przy milczącym rozmówcy — czyli AEC
  // nie odejmuje głosu Buzza.
  api.analysers().mic.ustawPoziom(0.5);

  await odtworzFragmentTts(api, "ctx-aec-zle");
  assert.equal(env.tracks[0].enabled, true, "na początku mikrofon otwarty");

  const prog = api.progAec();
  await czekajNaPomiarAec(api);

  assert.equal(api.polduplexWymuszony(), true,
    "pomiar ma wymusić półdupleks");
  assert.equal(env.tracks[0].enabled, false,
    "po wymuszeniu mikrofon zostaje wyciszony na czas mowy");

  const pomiar = env.diagnostyka.find(function (d) {
    return d.type === "aec_pomiar";
  });
  assert.equal(pomiar.aec_dziala, false);
  assert.ok(pomiar.rms > prog.prog);

  const wymuszenie = env.diagnostyka.find(function (d) {
    return d.type === "polduplex_wymuszony";
  });
  assert.equal(wymuszenie.reason, "echo_w_mikrofonie");

  env.sandbox.BuzzAgent.stop();
});

test("pomiar AEC: cisza w mikrofonie zostawia mikrofon otwarty", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  // Domyślny poziom atrapy to cisza.
  await odtworzFragmentTts(api, "ctx-aec-ok");

  await czekajNaPomiarAec(api);

  assert.equal(api.polduplexWymuszony(), false);
  assert.equal(env.tracks[0].enabled, true);

  const pomiar = env.diagnostyka.find(function (d) {
    return d.type === "aec_pomiar";
  });
  assert.equal(pomiar.aec_dziala, true);

  env.sandbox.BuzzAgent.stop();
});

test("mowa rozmówcy w trakcie pomiaru AEC unieważnia wynik", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  // Rozmówca mówi, więc RMS mikrofonu nie mówi nic o echu.
  api.analysers().mic.ustawPoziom(0.5);
  await odtworzFragmentTts(api, "ctx-aec-mowa");

  api.receiveRealtime({ type: "input_audio_buffer.speech_started" });

  await czekajNaPomiarAec(api);

  assert.equal(api.polduplexWymuszony(), false,
    "nierozstrzygnięty pomiar nie wymusza półdupleksu");

  const niemozliwy = env.diagnostyka.find(function (d) {
    return d.type === "aec_pomiar_niemozliwy";
  });
  assert.equal(niemozliwy.reason, "mowa_rozmowcy");

  assert.equal(
    env.diagnostyka.some(function (d) { return d.type === "aec_pomiar"; }),
    false,
    "pomiar nie powinien dać wyniku",
  );

  env.sandbox.BuzzAgent.stop();
});

// ============================================================
// WERSJA TESTOWA WIDGETU — kiedy Buzz milknie
// ============================================================

function zdarzeniaKanalu(env, typ) {
  return env.kanal().filter(function (zdarzenie) {
    return zdarzenie.type === typ;
  });
}

test("klasyfikator: potaknięcia, powtórzenia, słowa zatrzymania, trzy słowa", () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();

  // Wynik przychodzi z piaskownicy vm, więc ma inny prototyp niż
  // obiekty testu. Porównujemy pola, nie obiekty.
  function ocena(tekst) {
    const wynik = api.klasyfikuj(tekst);
    return wynik.decyzja + "/" + wynik.regula;
  }

  // Pojedyncze potaknięcie i jego powtórzenia nie przerywają Buzza.
  assert.equal(ocena("mhm"), "potakniecie/same_potakniecia");
  assert.equal(ocena("Tak, tak, tak."), "potakniecie/same_potakniecia");
  assert.equal(ocena("aha aha"), "potakniecie/same_potakniecia");
  assert.equal(ocena("no"), "potakniecie/same_potakniecia");
  assert.equal(ocena("okej, mhm"), "potakniecie/same_potakniecia");
  assert.equal(ocena("yhm. Mm!"), "potakniecie/same_potakniecia");
  assert.equal(ocena(""), "potakniecie/pusta");

  // Słowo zatrzymania działa już przy jednym wystąpieniu.
  ["stop", "poczekaj", "czekaj", "zaczekaj", "chwila", "moment"]
    .forEach(function (slowo) {
      assert.equal(ocena(slowo), "zatrzymanie/slowo_zatrzymania", slowo);
    });

  assert.equal(ocena("Stop!"), "zatrzymanie/slowo_zatrzymania");
  assert.equal(ocena("tak, tak, moment"), "zatrzymanie/slowo_zatrzymania");

  // Trzy słowa po odrzuceniu potaknięć — rozmówca zaczął zdanie.
  assert.equal(ocena("no dobra, ale mam pytanie"), "zatrzymanie/trzy_slowa");
  assert.equal(ocena("a co to jest"), "zatrzymanie/trzy_slowa");

  // Jedno albo dwa istotne słowa: nadal odpowiadamy, bo zignorowanie
  // prawdziwej wypowiedzi byłoby gorsze niż przerwanie Buzza.
  assert.equal(ocena("a co"), "zatrzymanie/krotka_wypowiedz");
  assert.equal(ocena("tak, ale"), "zatrzymanie/krotka_wypowiedz");
});

test("mowa rozmówcy ścisza Buzza, a po progu czasu go zatrzymuje", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  assert.equal(api.recznieTury(), true, "backend oddał sterowanie turami");
  assert.equal(api.glosnosc(), 1);

  await odtworzFragmentTts(api, "ctx-prog");
  api.receiveRealtime({ type: "input_audio_buffer.speech_started" });

  // Natychmiast ściszenie, nie zatrzymanie.
  assert.equal(api.glosnosc(), 0.25);
  assert.equal(env.zrodla[0].stopped, false,
    "potaknięcie nie może zatrzymać odtwarzania");

  await new Promise(function (resolve) {
    setTimeout(resolve, api.progZdania() + 200);
  });

  // Mowa trwała dłużej niż próg, więc Buzz milknie.
  assert.equal(env.zrodla[0].stopped, true);
  assert.equal(api.glosnosc(), 1, "po zatrzymaniu głośność wraca");

  const decyzja = env.diagnostyka.find(function (d) {
    return d.type === "decyzja_zatrzymania";
  });
  assert.equal(decyzja.regula, "czas_mowy");

  env.sandbox.BuzzAgent.stop();
});

test("samo potaknięcie: Buzz mówi dalej, pozycja usunięta, bez odpowiedzi", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  await odtworzFragmentTts(api, "ctx-mhm");
  api.receiveRealtime({ type: "input_audio_buffer.speech_started" });
  assert.equal(api.glosnosc(), 0.25);

  // Wypowiedź krótsza niż próg czasu.
  api.receiveRealtime({ type: "input_audio_buffer.speech_stopped" });
  api.receiveRealtime({
    type: "input_audio_buffer.committed",
    item_id: "item-mhm",
  });
  api.receiveRealtime({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "item-mhm",
    transcript: "mhm",
  });

  assert.equal(env.zrodla[0].stopped, false, "Buzz ma mówić dalej");
  assert.equal(api.glosnosc(), 1, "głośność wraca do pełnej");

  const usuniecia = zdarzeniaKanalu(env, "conversation.item.delete");
  assert.equal(usuniecia.length, 1);
  assert.equal(usuniecia[0].item_id, "item-mhm");

  assert.equal(zdarzeniaKanalu(env, "response.create").length, 0,
    "model nie ma odpowiadać na samo potaknięcie");

  // Próg czasu nie może już wypalić po decyzji.
  await new Promise(function (resolve) {
    setTimeout(resolve, api.progZdania() + 150);
  });
  assert.equal(env.zrodla[0].stopped, false);

  env.sandbox.BuzzAgent.stop();
});

test("prawdziwa wypowiedź w trakcie mowy Buzza: zatrzymanie i odpowiedź", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  await odtworzFragmentTts(api, "ctx-pytanie");
  api.receiveRealtime({ type: "input_audio_buffer.speech_started" });
  api.receiveRealtime({ type: "input_audio_buffer.speech_stopped" });
  api.receiveRealtime({
    type: "input_audio_buffer.committed",
    item_id: "item-pytanie",
  });
  api.receiveRealtime({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "item-pytanie",
    transcript: "a co to właściwie znaczy",
  });

  assert.equal(env.zrodla[0].stopped, true, "Buzz ma zamilknąć");
  assert.equal(api.glosnosc(), 1);

  assert.equal(zdarzeniaKanalu(env, "conversation.item.delete").length, 0,
    "prawdziwej wypowiedzi nie usuwamy z historii");
  assert.equal(zdarzeniaKanalu(env, "response.create").length, 1);

  const decyzja = env.diagnostyka.filter(function (d) {
    return d.type === "decyzja_zatrzymania";
  }).at(-1);
  assert.equal(decyzja.regula, "trzy_slowa");
  assert.equal(decyzja.transkrypcja, "a co to właściwie znaczy");

  env.sandbox.BuzzAgent.stop();
});

test("słowo zatrzymania milczącego Buzza nie czeka na próg czasu", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  await odtworzFragmentTts(api, "ctx-stop");
  api.receiveRealtime({ type: "input_audio_buffer.speech_started" });
  api.receiveRealtime({
    type: "input_audio_buffer.committed",
    item_id: "item-stop",
  });
  api.receiveRealtime({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "item-stop",
    transcript: "stop",
  });

  assert.equal(env.zrodla[0].stopped, true);

  const decyzja = env.diagnostyka.filter(function (d) {
    return d.type === "decyzja_zatrzymania";
  }).at(-1);
  assert.equal(decyzja.regula, "slowo_zatrzymania");

  env.sandbox.BuzzAgent.stop();
});

test("gdy Buzz nie mówi, odpowiedź idzie od razu po zamknięciu tury", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  api.receiveRealtime({ type: "input_audio_buffer.speech_started" });
  api.receiveRealtime({ type: "input_audio_buffer.speech_stopped" });
  api.receiveRealtime({
    type: "input_audio_buffer.committed",
    item_id: "item-zwykle",
  });

  // Żadnego czekania na transkrypcję w normalnej wymianie.
  assert.equal(zdarzeniaKanalu(env, "response.create").length, 1);

  const powod = env.diagnostyka.filter(function (d) {
    return d.type === "response_create";
  }).at(-1);
  assert.equal(powod.reason, "tura_bez_mowy_buzza");

  // Transkrypcja dociera później i nie może dołożyć drugiej odpowiedzi.
  api.receiveRealtime({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "item-zwykle",
    transcript: "jakie macie rozwiązania",
  });
  assert.equal(zdarzeniaKanalu(env, "response.create").length, 1);

  env.sandbox.BuzzAgent.stop();
});

test("sesja produkcyjna: widget nie wtrąca się w tury", async () => {
  const env = utworzSrodowisko({ recznieTury: false });
  const api = env.zaladujAgentaNowy();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  assert.equal(api.recznieTury(), false);

  await odtworzFragmentTts(api, "ctx-produkcja");
  api.receiveRealtime({ type: "input_audio_buffer.speech_started" });

  // Zachowanie jak w agent.js: natychmiastowe przerwanie, bez ściszania.
  assert.equal(env.zrodla[0].stopped, true);

  api.receiveRealtime({
    type: "input_audio_buffer.committed",
    item_id: "item-prod",
  });
  api.receiveRealtime({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "item-prod",
    transcript: "mhm",
  });

  assert.equal(zdarzeniaKanalu(env, "response.create").length, 0,
    "odpowiedzi tworzy serwer");
  assert.equal(zdarzeniaKanalu(env, "conversation.item.delete").length, 0);

  env.sandbox.BuzzAgent.stop();
});

test("watchdog ponawia response.create, gdy serwer nie potwierdzi", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  api.receiveRealtime({
    type: "input_audio_buffer.committed",
    item_id: "item-watchdog",
  });
  assert.equal(zdarzeniaKanalu(env, "response.create").length, 1);

  await new Promise(function (resolve) {
    setTimeout(resolve, api.watchdogMs() + 300);
  });

  assert.equal(zdarzeniaKanalu(env, "response.create").length, 2,
    "brak response.created ma wywołać jedno ponowienie");

  const ponowienie = env.diagnostyka.find(function (d) {
    return d.type === "response_create_ponowienie";
  });
  assert.ok(ponowienie, "ponowienie ma być zalogowane");

  env.sandbox.BuzzAgent.stop();
});

test("response.created zatrzymuje watchdog", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();

  api.receiveRealtime({
    type: "input_audio_buffer.committed",
    item_id: "item-ok",
  });
  api.receiveRealtime({ type: "response.created" });

  await new Promise(function (resolve) {
    setTimeout(resolve, api.watchdogMs() + 300);
  });

  assert.equal(zdarzeniaKanalu(env, "response.create").length, 1,
    "potwierdzona odpowiedź nie może być ponawiana");
  assert.equal(
    env.diagnostyka.some(function (d) {
      return d.type === "response_create_ponowienie";
    }),
    false,
  );

  env.sandbox.BuzzAgent.stop();
});

test("pomiar: opóźnienie między pierwszą deltą tekstu i jego końcem", async () => {
  const env = utworzSrodowisko();
  const api = env.zaladujAgentaNowy();
  await env.sandbox.BuzzAgent.start();
  api.openChannel();
  api.installTtsSocket();

  api.receiveRealtime({
    type: "input_audio_buffer.committed",
    item_id: "item-pomiar",
  });

  api.receiveRealtime({
    type: "response.output_text.delta",
    response_id: "response-pomiar",
    delta: "Dzień ",
  });
  api.receiveRealtime({
    type: "response.output_text.delta",
    response_id: "response-pomiar",
    delta: "dobry.",
  });
  api.receiveRealtime({
    type: "response.output_text.done",
    response_id: "response-pomiar",
    text: "Dzień dobry.",
  });

  const pomiar = env.diagnostyka.filter(function (d) {
    return d.type === "pomiar_tekstu";
  });

  assert.equal(pomiar.length, 1, "pomiar ma polecieć dokładnie raz");
  assert.equal(pomiar[0].response_id, "response-pomiar");
  assert.equal(typeof pomiar[0].generowanie_ms, "number");
  assert.equal(typeof pomiar[0].pierwsza_delta_ms, "number");

  // Synteza startuje asynchronicznie, tak jak w produkcji.
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }

  // Sposób wysyłania do ElevenLabs zostaje bez zmian: całe zdanie
  // idzie jednym domknięciem po zakończeniu odpowiedzi, nie przyrostowo.
  const domkniecia = env.wyslaneTts.filter(function (payload) {
    return payload.flush === true;
  });
  assert.equal(domkniecia.length, 1);
  assert.equal(domkniecia[0].text.includes("Dzień dobry."), true);

  env.sandbox.BuzzAgent.stop();
});
