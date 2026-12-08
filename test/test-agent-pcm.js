"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function przygotujWidget() {
  const zdarzenia = [];
  const zrodla = [];
  const wyslane = [];

  class AudioContextMock {
    constructor() {
      this.currentTime = 1;
      this.destination = { name: "destination" };
      this.state = "suspended";
      this.resumeResolved = false;
    }

    async resume() {
      await Promise.resolve();
      this.state = "running";
      this.resumeResolved = true;
    }

    createBuffer(_channels, length, sampleRate) {
      const channel = new Float32Array(length);
      return {
        duration: length / sampleRate,
        getChannelData() { return channel; },
      };
    }

    createBufferSource() {
      const source = {
        connectedTo: null,
        started: false,
        onended: null,
        connect(destination) { this.connectedTo = destination; },
        disconnect() {},
        start() { this.started = true; },
        stop() { this.stopped = true; },
      };
      zrodla.push(source);
      return source;
    }

    close() { return Promise.resolve(); }
  }

  const sandbox = {
    AbortController,
    AudioContextMock,
    CustomEvent: class CustomEvent {
      constructor(type, init) { this.type = type; this.detail = init.detail; }
    },
    Map,
    Set,
    URLSearchParams,
    Uint8Array,
    DataView,
    Float32Array,
    Promise,
    WebSocket: class WebSocketMock {},
    atob(value) { return Buffer.from(value, "base64").toString("binary"); },
    console: { log() {}, error() {} },
    document: {
      addEventListener() {},
      dispatchEvent(event) { zdarzenia.push(event.detail); },
      createElement() { return {}; },
      getElementById() { return null; },
    },
    navigator: {},
    performance: { now() { return 100; } },
    setTimeout,
    clearTimeout,
  };
  // addEventListener: agent.js rejestruje przy ładowaniu listener
  // "pagehide", żeby zgłosić koniec transkryptu przy zamknięciu karty.
  sandbox.window = {
    AudioContext: AudioContextMock,
    addEventListener() {},
  };
  sandbox.WebSocket.OPEN = 1;
  vm.createContext(sandbox);

  const plik = path.resolve(__dirname, "../static/widget/agent.js");
  const kod = fs.readFileSync(plik, "utf8") + `
    ;globalThis.__pcmTest = {
      async prepareAudio() {
        outputMode = "text";
        await przygotujAudioContextTts();
        return ttsAudioContext;
      },
      addContext(contextId) {
        const context = {
          contextId,
          responseId: "response-test",
          generation: ttsGeneration,
          cancelled: false,
          closed: false,
          inputClosed: false,
          isFinal: false,
          pendingSources: 0,
          audioChunks: 0,
          totalBytes: 0,
          sentAt: 0,
          firstAudioAt: 0,
        };
        ttsContexts.set(contextId, context);
        ttsContextByResponse.set(context.responseId, contextId);
        ttsSocket = { readyState: WebSocket.OPEN, send(value) { __sent.push(JSON.parse(value)); } };
        return context;
      },
      closeInput(context) { zamknijWejscieKontekstuTts(context); },
      receive(message) { obsluzWiadomoscTts({ data: JSON.stringify(message) }); },
      receiveRealtime(message) {
        outputMode = "text";
        odbierzZdarzenie({ data: JSON.stringify(message) });
      },
      stop() { zamknijTts(); },
      hasContext(contextId) { return ttsContexts.has(contextId); },
    };
  `;
  sandbox.__sent = wyslane;
  vm.runInContext(kod, sandbox, { filename: "agent.js" });

  return { api: sandbox.__pcmTest, zdarzenia, zrodla, wyslane };
}

test("realne ramki ElevenLabs PCM są kolejkowane do zakończenia kontekstu", async () => {
  const { api, zdarzenia, zrodla, wyslane } = przygotujWidget();
  const audioContext = await api.prepareAudio();
  assert.equal(audioContext.state, "running");
  assert.equal(audioContext.resumeResolved, true);

  const context = api.addContext("ctx-test");
  api.closeInput(context);
  assert.equal(wyslane.length, 1);
  assert.equal(wyslane[0].context_id, "ctx-test");
  assert.equal(wyslane[0].close_context, true);
  assert.equal(api.hasContext("ctx-test"), true);

  const pcm = Buffer.from([0x00, 0x00, 0xff, 0x7f, 0x00, 0x80]).toString("base64");
  api.receive({ audio: pcm, isFinal: null, contextId: "ctx-test" });

  assert.equal(zrodla.length, 1, "ramka audio powinna utworzyć źródło bufora");
  assert.equal(zrodla[0].connectedTo, audioContext.destination);
  assert.equal(zrodla[0].started, true);
  assert.equal(api.hasContext("ctx-test"), true);

  api.receive({ audio: null, isFinal: true, contextId: "ctx-test" });
  assert.equal(api.hasContext("ctx-test"), true, "kontekst czeka na koniec źródła");
  zrodla[0].onended();
  assert.equal(api.hasContext("ctx-test"), false);

  const typy = zdarzenia.map((event) => event.type);
  assert.ok(typy.includes("tts_audio_chunk_received"));
  assert.ok(typy.includes("tts_context_final"));
  assert.ok(typy.includes("audio_buffer_queued"));
  assert.ok(typy.includes("audio_source_started"));
  assert.ok(typy.includes("audio_source_ended"));
  assert.equal(JSON.stringify(zdarzenia).includes(pcm), false);
});

test("speech_started zatrzymuje bieżące PCM i usuwa anulowany kontekst", async () => {
  const { api, zrodla } = przygotujWidget();
  await api.prepareAudio();
  api.addContext("ctx-barge-in");
  const pcm = Buffer.from([0x00, 0x00]).toString("base64");
  api.receive({ audio: pcm, isFinal: null, contextId: "ctx-barge-in" });

  api.receiveRealtime({ type: "input_audio_buffer.speech_started" });

  assert.equal(zrodla[0].stopped, true);
  assert.equal(api.hasContext("ctx-barge-in"), false);
});

test("Stop zatrzymuje bieżące PCM i usuwa kontekst", async () => {
  const { api, zrodla } = przygotujWidget();
  await api.prepareAudio();
  api.addContext("ctx-stop");
  const pcm = Buffer.from([0x00, 0x00]).toString("base64");
  api.receive({ audio: pcm, isFinal: null, contextId: "ctx-stop" });

  api.stop();

  assert.equal(zrodla[0].stopped, true);
  assert.equal(api.hasContext("ctx-stop"), false);
});
