import hashlib
import json
import os
import re
import shutil
import socket
import sqlite3
import tempfile
import unittest
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID

import httpx
from fastapi.testclient import TestClient


for variable in (
    "REALTIME_MODEL",
    "REALTIME_VOICE",
    "OPENAI_OUTPUT_MODE",
    "TRANSCRIBE_MODEL",
    "NOISE_REDUCTION",
    "MAX_OUTPUT_TOKENS",
    "EXTRA_ORIGINS",
    "SESSION_LIMIT_PER_MINUTE",
    "LEAD_LIMIT_PER_HOUR",
    "ELEVENLABS_API_KEY",
    "ELEVENLABS_VOICE_ID",
    "ELEVENLABS_MODEL_ID",
    "ELEVENLABS_LANGUAGE_CODE",
    "ELEVENLABS_OUTPUT_FORMAT",
    "TRANSKRYPTY_WLACZONE",
    "TRANSKRYPTY_RETENCJA_DNI",
    "TRANSKRYPT_LIMIT_PER_MINUTE",
):
    os.environ.pop(variable, None)

os.environ["OPENAI_API_KEY"] = "test-openai-key-never-sent"
os.environ["MAKE_WEBHOOK"] = "https://mock.invalid/contact"
os.environ["SAFETY_ID_SECRET"] = "test-safety-secret"
os.environ["ELEVENLABS_API_KEY"] = "test-elevenlabs-key-never-sent"
os.environ["ELEVENLABS_VOICE_ID"] = "hIssydxXZ1WuDorjx6Ic"
os.environ["ELEVENLABS_MODEL_ID"] = "eleven_flash_v2_5"
os.environ["ELEVENLABS_LANGUAGE_CODE"] = "pl"
os.environ["ELEVENLABS_OUTPUT_FORMAT"] = "pcm_24000"
os.environ["TRANSKRYPTY_DB"] = str(
    Path(tempfile.gettempdir()) / "buzzwind-testy-transkrypty.db"
)

from app import main  # noqa: E402
from app import transkrypty  # noqa: E402


ALLOWED_ORIGIN = "https://buzzwind.ai"
OPENAI_CLIENT_SECRETS_URL = (
    "https://api.openai.com/v1/realtime/client_secrets"
)
MAKE_WEBHOOK_URL = "https://mock.invalid/contact"
ELEVENLABS_TTS_TOKEN_URL = (
    "https://api.elevenlabs.io/v1/single-use-token/tts_websocket"
)
TEST_ELEVENLABS_API_KEY = "test-elevenlabs-key-never-sent"
TEST_ELEVENLABS_TOKEN = "sutkn_test_contract_token"

EXPECTED_KEYWORDS = [
    "Buzzwind",
    "hurtownia",
    "POS",
    "kiosk",
    "HDS",
    "WZ",
    "KSeF",
    "paleta",
    "konfigurator",
    "wycena",
]


# Oryginalny connect zachowany przed jakąkolwiek podmianą — gwardia
# sieciowa musi mieć do czego się odwołać, gdy przepuszcza loopback.
_ORIGINAL_SOCKET_CONNECT = socket.socket.connect


def _guarded_socket_connect(self, address, *args, **kwargs):
    """
    Przepuszcza wyłącznie loopback, resztę zatrzymuje.

    Loopback musi przejść, bo ProactorEventLoop na Windows tworzy swój
    self-pipe przez socket.socketpair(), a ta na Windows nie ma AF_UNIX
    i schodzi do fallbacku po TCP po adresie 127.0.0.1. Bez tego wyjątku
    każdy test korzystający z TestClient wywala się pod Windows na
    własnej gwardii, zanim dojdzie do żądania.

    Każdy inny adres to próba realnego wyjścia w sieć.
    """

    host = address[0] if isinstance(address, tuple) else address

    if host in ("127.0.0.1", "::1", "localhost"):
        return _ORIGINAL_SOCKET_CONNECT(self, address, *args, **kwargs)

    raise AssertionError(
        "Test próbował otworzyć prawdziwe połączenie sieciowe."
    )


class ContractTestCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = TestClient(main.app)

    @classmethod
    def tearDownClass(cls):
        cls.client.close()

    def setUp(self):
        main._rate_buckets.clear()
        main._recent_leads.clear()

        self._network_guard = patch.object(
            main.httpx,
            "AsyncClient",
            side_effect=AssertionError(
                "Niespodziewane wywołanie HTTP nie zostało zamockowane."
            ),
        )
        self._socket_guard = patch.object(
            socket.socket,
            "connect",
            _guarded_socket_connect,
        )

        self._network_guard.start()
        self._socket_guard.start()

    def tearDown(self):
        self._socket_guard.stop()
        self._network_guard.stop()

    @contextmanager
    def mocked_http(self, expected_url, response=None, exception=None):
        client_mock = MagicMock()

        async def post(url, **kwargs):
            if url != expected_url:
                raise AssertionError(
                    f"Niespodziewany URL HTTP: {url!r}"
                )

            if exception is not None:
                raise exception

            return response

        client_mock.post = AsyncMock(side_effect=post)

        with patch.object(main.httpx, "AsyncClient") as constructor:
            constructor.return_value.__aenter__.return_value = client_mock
            constructor.return_value.__aexit__.return_value = False
            yield constructor, client_mock

    @staticmethod
    def http_response(status_code, payload):
        return httpx.Response(
            status_code=status_code,
            json=payload,
            request=httpx.Request("POST", "https://mock.invalid/request"),
        )

    def post_session(self, body=None, origin=ALLOWED_ORIGIN):
        openai_payload = {
            "value": "ek_test_contract_secret",
            "expires_at": 1_800_000_000,
        }
        response = self.http_response(200, openai_payload)
        headers = {} if origin is None else {"Origin": origin}

        with self.mocked_http(
            OPENAI_CLIENT_SECRETS_URL,
            response=response,
        ) as (constructor, client_mock):
            result = self.client.post(
                "/api/session",
                headers=headers,
                json={} if body is None else body,
            )

        return result, openai_payload, constructor, client_mock

    def assert_validation_error(
        self,
        payload,
        field,
        error_type,
        message_fragment=None,
    ):
        response = self.client.post(
            "/api/tool/zapisz-prosbe-o-kontakt",
            headers={"Origin": ALLOWED_ORIGIN},
            json=payload,
        )

        self.assertEqual(response.status_code, 422)
        body = response.json()
        self.assertEqual(list(body), ["detail"])
        self.assertIsInstance(body["detail"], list)
        self.assertEqual(len(body["detail"]), 1)

        error = body["detail"][0]
        self.assertEqual(error["loc"], ["body", field])
        self.assertEqual(error["type"], error_type)
        self.assertIn("msg", error)
        self.assertIn("input", error)

        if message_fragment:
            self.assertIn(message_fragment, error["msg"])

        return error


class HealthContractTests(ContractTestCase):
    def test_health_contract(self):
        response = self.client.get("/health")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {
                "ok": True,
                "service": "buzzwind-voice-agent",
                "model": "gpt-realtime-2.1",
            },
        )


class SessionContractTests(ContractTestCase):
    def assert_audio_input_contract(self, session):
        audio_input = session["audio"]["input"]

        self.assertEqual(
            audio_input["transcription"],
            {
                "model": "gpt-transcribe",
                "keywords": EXPECTED_KEYWORDS,
            },
        )
        self.assertEqual(
            audio_input["noise_reduction"],
            {"type": "far_field"},
        )
        self.assertEqual(
            audio_input["turn_detection"],
            {
                "type": "server_vad",
                "threshold": 0.5,
                "prefix_padding_ms": 300,
                "silence_duration_ms": 700,
            },
        )

    def test_valid_session_payload_and_forwarded_response(self):
        response, openai_payload, constructor, client_mock = (
            self.post_session({"sekcja": "start"})
        )

        self.assertEqual(response.status_code, 200)

        # Odpowiedź OpenAI jest przekazywana bez zmian, a backend dokleja
        # wyłącznie własny blok "buzzwind" z danymi transkryptu.
        body = response.json()

        for klucz, wartosc in openai_payload.items():
            self.assertEqual(body[klucz], wartosc)

        self.assertEqual(
            set(body) - set(openai_payload),
            {"buzzwind"},
        )
        constructor.assert_called_once_with(timeout=20)
        client_mock.post.assert_awaited_once()

        call = client_mock.post.await_args
        self.assertEqual(call.args[0], OPENAI_CLIENT_SECRETS_URL)
        self.assertIn("Authorization", call.kwargs["headers"])
        self.assertIn(
            "OpenAI-Safety-Identifier",
            call.kwargs["headers"],
        )

        session = call.kwargs["json"]["session"]
        self.assertEqual(session["type"], "realtime")
        self.assertEqual(session["model"], "gpt-realtime-2.1")
        self.assertEqual(session["output_modalities"], ["audio"])
        self.assertEqual(session["audio"]["output"]["voice"], "cedar")
        self.assertEqual(
            session["audio"]["input"]["transcription"]["model"],
            "gpt-transcribe",
        )
        self.assertEqual(
            session["audio"]["input"]["noise_reduction"]["type"],
            "far_field",
        )
        self.assertEqual(
            session["audio"]["input"]["turn_detection"],
            {
                "type": "server_vad",
                "threshold": 0.5,
                "prefix_padding_ms": 300,
                "silence_duration_ms": 700,
            },
        )
        self.assertEqual(session["max_output_tokens"], 600)
        self.assertTrue(session["instructions"])
        self.assertIn("Buzz", session["instructions"])

        tools = session["tools"]
        self.assertEqual(len(tools), 1)
        self.assertEqual(tools[0]["name"], "zapisz_prosbe_o_kontakt")

    def test_allowed_voice_is_forwarded(self):
        response, _, _, client_mock = self.post_session(
            {"sekcja": "start", "glos": "marin"}
        )

        self.assertEqual(response.status_code, 200)
        session = client_mock.post.await_args.kwargs["json"]["session"]
        self.assertEqual(session["audio"]["output"]["voice"], "marin")

    def test_missing_voice_uses_cedar(self):
        response, _, _, client_mock = self.post_session(
            {"sekcja": "start"}
        )

        self.assertEqual(response.status_code, 200)
        session = client_mock.post.await_args.kwargs["json"]["session"]
        self.assertEqual(session["audio"]["output"]["voice"], "cedar")

    def test_disallowed_voice_is_rejected(self):
        response = self.client.post(
            "/api/session",
            headers={"Origin": ALLOWED_ORIGIN},
            json={"sekcja": "start", "glos": "unsupported-voice"},
        )

        self.assertEqual(response.status_code, 422)
        error = response.json()["detail"][0]
        self.assertEqual(error["loc"], ["body", "glos"])
        self.assertEqual(error["type"], "literal_error")

    def test_allowed_origin_reaches_openai_mock(self):
        response, _, constructor, _ = self.post_session(
            {"sekcja": "start"},
            origin=ALLOWED_ORIGIN,
        )

        self.assertEqual(response.status_code, 200)
        constructor.assert_called_once_with(timeout=20)

    def test_missing_origin_is_rejected(self):
        response = self.client.post(
            "/api/session",
            json={"sekcja": "start"},
        )

        self.assertEqual(response.status_code, 403)
        self.assertEqual(
            response.json(),
            {"detail": "Niedozwolone źródło żądania."},
        )

    def test_disallowed_origin_is_rejected(self):
        response = self.client.post(
            "/api/session",
            headers={"Origin": "https://example.invalid"},
            json={"sekcja": "start"},
        )

        self.assertEqual(response.status_code, 403)
        self.assertEqual(
            response.json(),
            {"detail": "Niedozwolone źródło żądania."},
        )

    def test_keywords_in_session_payload_are_exact(self):
        response, _, _, client_mock = self.post_session(
            {"sekcja": "start"}
        )

        self.assertEqual(response.status_code, 200)
        session = client_mock.post.await_args.kwargs["json"]["session"]
        keywords = session["audio"]["input"]["transcription"][
            "keywords"
        ]
        self.assertEqual(keywords, EXPECTED_KEYWORDS)

    def test_missing_output_mode_defaults_to_audio(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("OPENAI_OUTPUT_MODE", None)
            self.assertEqual(main.read_openai_output_mode(), "audio")

        self.assertEqual(main.OPENAI_OUTPUT_MODE, "audio")

    def test_explicit_audio_mode_preserves_session_contract(self):
        with patch.object(main, "OPENAI_OUTPUT_MODE", "audio"):
            response, _, _, client_mock = self.post_session(
                {"sekcja": "start", "glos": "marin"}
            )

        self.assertEqual(response.status_code, 200)
        session = client_mock.post.await_args.kwargs["json"]["session"]
        self.assertEqual(session["output_modalities"], ["audio"])
        self.assert_audio_input_contract(session)
        self.assertEqual(session["audio"]["output"], {"voice": "marin"})
        self.assertEqual(session["max_output_tokens"], 600)
        self.assertEqual(session["tool_choice"], "auto")

    def test_output_mode_is_normalized(self):
        for value, expected in (
            (" AUDIO ", "audio"),
            ("Text", "text"),
            (" text ", "text"),
        ):
            with self.subTest(value=value):
                with patch.dict(
                    os.environ,
                    {"OPENAI_OUTPUT_MODE": value},
                ):
                    self.assertEqual(
                        main.read_openai_output_mode(),
                        expected,
                    )

    def test_invalid_output_mode_stops_configuration(self):
        with patch.dict(
            os.environ,
            {"OPENAI_OUTPUT_MODE": "speech"},
        ):
            with self.assertRaisesRegex(
                RuntimeError,
                "OPENAI_OUTPUT_MODE.*audio.*text",
            ):
                main.read_openai_output_mode()

    def test_text_mode_keeps_audio_input_and_omits_audio_output(self):
        with patch.object(main, "OPENAI_OUTPUT_MODE", "text"):
            response, _, _, client_mock = self.post_session(
                {"sekcja": "start", "glos": "marin"}
            )

        self.assertEqual(response.status_code, 200)
        session = client_mock.post.await_args.kwargs["json"]["session"]
        self.assertEqual(session["output_modalities"], ["text"])
        self.assertNotIn("audio", session["output_modalities"])
        self.assertEqual(len(session["output_modalities"]), 1)
        self.assert_audio_input_contract(session)
        self.assertNotIn("output", session["audio"])
        self.assertNotIn("voice", session["audio"])
        self.assertNotIn("marin", repr(session["audio"]))
        self.assertNotIn("cedar", repr(session["audio"]))

    def test_text_mode_preserves_instructions_context_and_tools(self):
        with patch.object(main, "OPENAI_OUTPUT_MODE", "text"):
            response, _, _, client_mock = self.post_session(
                {"sekcja": "agent", "glos": "cedar"}
            )

        self.assertEqual(response.status_code, 200)
        session = client_mock.post.await_args.kwargs["json"]["session"]
        self.assertTrue(session["instructions"].startswith(main.INSTRUKCJE))
        self.assertIn("Buzz", session["instructions"])
        self.assertIn("# KONTEKST STRONY", session["instructions"])
        self.assertIn(main.SEKCJE["agent"], session["instructions"])
        self.assertEqual(session["max_output_tokens"], 600)
        self.assertEqual(session["tool_choice"], "auto")
        self.assertEqual(session["tools"], main.NARZEDZIA)

        tool = session["tools"][0]
        self.assertEqual(tool["name"], "zapisz_prosbe_o_kontakt")
        self.assertEqual(
            tool["parameters"]["required"],
            ["imie", "kontakt", "zgoda_na_kontakt"],
        )

    def test_text_and_audio_modes_use_the_same_tool_schema(self):
        sessions = {}

        for mode in ("audio", "text"):
            with patch.object(main, "OPENAI_OUTPUT_MODE", mode):
                response, _, _, client_mock = self.post_session(
                    {"sekcja": "start"}
                )

            self.assertEqual(response.status_code, 200)
            sessions[mode] = client_mock.post.await_args.kwargs["json"][
                "session"
            ]

        self.assertEqual(sessions["text"]["tools"], sessions["audio"]["tools"])


class TtsTokenContractTests(ContractTestCase):
    def post_tts_token(
        self,
        upstream_response=None,
        exception=None,
        origin=ALLOWED_ORIGIN,
    ):
        if upstream_response is None and exception is None:
            upstream_response = self.http_response(
                200,
                {"token": TEST_ELEVENLABS_TOKEN},
            )

        headers = {} if origin is None else {"Origin": origin}

        with patch.object(main, "OPENAI_OUTPUT_MODE", "text"):
            with self.mocked_http(
                ELEVENLABS_TTS_TOKEN_URL,
                response=upstream_response,
                exception=exception,
            ) as (constructor, client_mock):
                result = self.client.post(
                    "/api/tts/token",
                    headers=headers,
                )

        return result, constructor, client_mock

    def test_elevenlabs_configuration_is_read_once(self):
        self.assertEqual(
            main.ELEVENLABS_API_KEY,
            TEST_ELEVENLABS_API_KEY,
        )
        self.assertEqual(
            main.ELEVENLABS_VOICE_ID,
            "hIssydxXZ1WuDorjx6Ic",
        )
        self.assertEqual(
            main.ELEVENLABS_MODEL_ID,
            "eleven_flash_v2_5",
        )
        self.assertEqual(main.ELEVENLABS_LANGUAGE_CODE, "pl")
        self.assertEqual(main.ELEVENLABS_OUTPUT_FORMAT, "pcm_24000")

    def test_env_example_has_blank_api_key_when_source_is_available(self):
        env_path = Path(__file__).resolve().parents[1] / ".env.example"

        if not env_path.exists():
            # Obraz produkcyjny celowo nie kopiuje plików .env.
            self.assertFalse(Path("/srv/.env").exists())
            return

        content = env_path.read_text(encoding="utf-8")
        api_key_lines = [
            line
            for line in content.splitlines()
            if line.startswith("ELEVENLABS_API_KEY=")
        ]

        self.assertEqual(api_key_lines, ["ELEVENLABS_API_KEY="])
        self.assertNotIn(TEST_ELEVENLABS_API_KEY, content)
        self.assertIn(
            "ELEVENLABS_VOICE_ID=hIssydxXZ1WuDorjx6Ic",
            content,
        )
        self.assertIn(
            "ELEVENLABS_MODEL_ID=eleven_flash_v2_5",
            content,
        )
        self.assertIn("ELEVENLABS_LANGUAGE_CODE=pl", content)
        self.assertIn("ELEVENLABS_OUTPUT_FORMAT=pcm_24000", content)

    def test_success_contract_and_upstream_request(self):
        response, constructor, client_mock = self.post_tts_token()

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {
                "token": TEST_ELEVENLABS_TOKEN,
                "voice_id": "hIssydxXZ1WuDorjx6Ic",
                "model_id": "eleven_flash_v2_5",
                "language_code": "pl",
                "output_format": "pcm_24000",
                "expires_in_seconds": 900,
            },
        )
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.assertEqual(response.headers["Pragma"], "no-cache")
        self.assertNotIn(TEST_ELEVENLABS_API_KEY, response.text)

        constructor.assert_called_once_with(timeout=10)
        client_mock.post.assert_awaited_once()
        call = client_mock.post.await_args
        self.assertEqual(call.args, (ELEVENLABS_TTS_TOKEN_URL,))
        self.assertNotIn(TEST_ELEVENLABS_API_KEY, call.args[0])
        self.assertEqual(
            call.kwargs["headers"],
            {
                "xi-api-key": TEST_ELEVENLABS_API_KEY,
                "Accept": "application/json",
            },
        )
        self.assertNotIn("json", call.kwargs)
        self.assertNotIn("data", call.kwargs)
        self.assertNotIn("content", call.kwargs)

    def test_audio_mode_returns_409_without_upstream_call(self):
        with patch.object(main, "OPENAI_OUTPUT_MODE", "audio"):
            with patch.object(main.httpx, "AsyncClient") as constructor:
                response = self.client.post(
                    "/api/tts/token",
                    headers={"Origin": ALLOWED_ORIGIN},
                )

        self.assertEqual(response.status_code, 409)
        self.assertEqual(
            response.json(),
            {"detail": "Zewnętrzny TTS nie jest aktywny."},
        )
        constructor.assert_not_called()

    def test_missing_api_key_returns_503_without_secret_details(self):
        with patch.object(main, "OPENAI_OUTPUT_MODE", "text"):
            with patch.object(main, "ELEVENLABS_API_KEY", ""):
                with patch.object(main.httpx, "AsyncClient") as constructor:
                    response = self.client.post(
                        "/api/tts/token",
                        headers={"Origin": ALLOWED_ORIGIN},
                    )

        self.assertEqual(response.status_code, 503)
        self.assertEqual(
            response.json(),
            {"detail": "Usługa syntezy mowy nie jest skonfigurowana."},
        )
        self.assertNotIn("ELEVENLABS_API_KEY", response.text)
        self.assertNotIn(TEST_ELEVENLABS_API_KEY, response.text)
        constructor.assert_not_called()

    def test_missing_voice_id_returns_503_without_upstream_call(self):
        with patch.object(main, "OPENAI_OUTPUT_MODE", "text"):
            with patch.object(main, "ELEVENLABS_VOICE_ID", ""):
                with patch.object(main.httpx, "AsyncClient") as constructor:
                    response = self.client.post(
                        "/api/tts/token",
                        headers={"Origin": ALLOWED_ORIGIN},
                    )

        self.assertEqual(response.status_code, 503)
        self.assertEqual(
            response.json(),
            {"detail": "Usługa syntezy mowy nie jest skonfigurowana."},
        )
        constructor.assert_not_called()

    def test_missing_origin_is_rejected(self):
        response = self.client.post("/api/tts/token")

        self.assertEqual(response.status_code, 403)
        self.assertEqual(
            response.json(),
            {"detail": "Niedozwolone źródło żądania."},
        )

    def test_disallowed_origin_is_rejected(self):
        response = self.client.post(
            "/api/tts/token",
            headers={"Origin": "https://example.invalid"},
        )

        self.assertEqual(response.status_code, 403)
        self.assertEqual(
            response.json(),
            {"detail": "Niedozwolone źródło żądania."},
        )

    def test_tts_limiter_is_independent_from_session_limiter(self):
        for _ in range(main.SESSION_LIMIT_PER_MINUTE):
            session_response, _, _, _ = self.post_session(
                {"sekcja": "start"}
            )
            self.assertEqual(session_response.status_code, 200)

        response, _, client_mock = self.post_tts_token()

        self.assertEqual(response.status_code, 200)
        client_mock.post.assert_awaited_once()
        buckets = set(main._rate_buckets)
        self.assertTrue(any(key.startswith("session:") for key in buckets))
        self.assertTrue(any(key.startswith("tts-token:") for key in buckets))

    def test_tts_limiter_rejects_ninth_request_without_upstream_call(self):
        upstream_response = self.http_response(
            200,
            {"token": TEST_ELEVENLABS_TOKEN},
        )

        with patch.object(main, "OPENAI_OUTPUT_MODE", "text"):
            with self.mocked_http(
                ELEVENLABS_TTS_TOKEN_URL,
                response=upstream_response,
            ) as (_, client_mock):
                responses = [
                    self.client.post(
                        "/api/tts/token",
                        headers={"Origin": ALLOWED_ORIGIN},
                    )
                    for _ in range(main.TTS_TOKEN_LIMIT_PER_MINUTE + 1)
                ]

        self.assertTrue(all(item.status_code == 200 for item in responses[:8]))
        self.assertEqual(responses[8].status_code, 429)
        self.assertEqual(
            responses[8].json(),
            {"detail": "Zbyt wiele żądań. Spróbuj ponownie później."},
        )
        self.assertEqual(
            client_mock.post.await_count,
            main.TTS_TOKEN_LIMIT_PER_MINUTE,
        )

    def test_upstream_timeout_maps_to_504(self):
        exception = httpx.TimeoutException("mock timeout")

        response, _, _ = self.post_tts_token(exception=exception)

        self.assertEqual(response.status_code, 504)
        self.assertEqual(
            response.json(),
            {"detail": "Przekroczono czas tworzenia tokenu syntezy mowy."},
        )

    def test_upstream_connection_error_maps_to_502(self):
        exception = httpx.ConnectError(
            "mock connection error",
            request=httpx.Request("POST", ELEVENLABS_TTS_TOKEN_URL),
        )

        response, _, _ = self.post_tts_token(exception=exception)

        self.assertEqual(response.status_code, 502)
        self.assertEqual(
            response.json(),
            {"detail": "Nie udało się połączyć z usługą syntezy mowy."},
        )

    def test_upstream_http_error_does_not_leak_body_or_secrets(self):
        secret_token = "sutkn_must_not_leak_from_error"
        upstream_response = self.http_response(
            401,
            {
                "detail": secret_token,
                "api_key": TEST_ELEVENLABS_API_KEY,
            },
        )

        with patch.object(main, "log") as log_mock:
            response, _, _ = self.post_tts_token(
                upstream_response=upstream_response
            )

        self.assertEqual(response.status_code, 502)
        self.assertEqual(
            response.json(),
            {"detail": "Nie udało się utworzyć tokenu syntezy mowy."},
        )
        logged = repr(log_mock.method_calls)
        self.assertNotIn(secret_token, response.text)
        self.assertNotIn(TEST_ELEVENLABS_API_KEY, response.text)
        self.assertNotIn(secret_token, logged)
        self.assertNotIn(TEST_ELEVENLABS_API_KEY, logged)

    def test_invalid_upstream_json_maps_to_502_without_body_leak(self):
        secret_token = "sutkn_invalid_json_must_not_leak"
        upstream_response = httpx.Response(
            status_code=200,
            content=("not-json " + secret_token).encode("utf-8"),
            request=httpx.Request("POST", ELEVENLABS_TTS_TOKEN_URL),
        )

        with patch.object(main, "log") as log_mock:
            response, _, _ = self.post_tts_token(
                upstream_response=upstream_response
            )

        self.assertEqual(response.status_code, 502)
        self.assertEqual(
            response.json(),
            {"detail": "Usługa syntezy mowy zwróciła nieprawidłową odpowiedź."},
        )
        self.assertNotIn(secret_token, response.text)
        self.assertNotIn(secret_token, repr(log_mock.method_calls))

    def test_missing_or_empty_upstream_token_maps_to_502(self):
        for payload in ({}, {"token": ""}):
            with self.subTest(payload=payload):
                main._rate_buckets.clear()
                upstream_response = self.http_response(200, payload)

                response, _, _ = self.post_tts_token(
                    upstream_response=upstream_response
                )

                self.assertEqual(response.status_code, 502)
                self.assertEqual(
                    response.json(),
                    {
                        "detail": (
                            "Usługa syntezy mowy zwróciła "
                            "nieprawidłową odpowiedź."
                        )
                    },
                )


class InstructionContractTests(ContractTestCase):
    def test_start_section_returns_nonempty_base_instructions(self):
        instructions = main.build_instructions(
            main.SessionContext(sekcja="start")
        )

        self.assertTrue(instructions)
        self.assertIn("Buzz", instructions)
        self.assertIn("# JĘZYK ODPOWIEDZI", instructions)
        self.assertEqual(instructions, main.INSTRUKCJE)

    def test_agent_section_appends_page_context(self):
        instructions = main.build_instructions(
            main.SessionContext(sekcja="agent")
        )

        self.assertTrue(instructions)
        self.assertIn("Buzz", instructions)
        self.assertIn("# JĘZYK ODPOWIEDZI", instructions)
        self.assertIn("# KONTEKST STRONY", instructions)
        self.assertIn(main.SEKCJE["agent"], instructions)
        self.assertTrue(instructions.startswith(main.INSTRUKCJE))


class BusinessKnowledgeContractTests(ContractTestCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.instructions = main.INSTRUKCJE
        cls.lower = cls.instructions.lower()

    def assert_contains_all(self, *fragments):
        for fragment in fragments:
            with self.subTest(fragment=fragment):
                self.assertIn(fragment, self.instructions)

    def test_instruction_file_is_the_exact_runtime_source(self):
        instruction_path = Path(main.__file__).with_name("instrukcje.md")

        self.assertEqual(
            instruction_path.read_text(encoding="utf-8"),
            main.INSTRUKCJE,
        )

    def test_language_section_is_unchanged(self):
        # Poprzednio test chronił sekcję WYMOWA I AKCENT. Sekcja
        # została świadomie usunięta: od migracji na ElevenLabs prompt
        # OpenAI nie steruje już wymową, więc polecenia dźwiękowe nic
        # nie robiły. Zastąpiła ją sekcja JĘZYK ODPOWIEDZI, która
        # pilnuje wyboru języka i zapisu nazwy firmy, nie brzmienia.
        start = self.instructions.index("# JĘZYK ODPOWIEDZI")
        end = self.instructions.index("\n\n---", start)
        section = self.instructions[start:end]

        # Pilnujemy treści, nie formatowania: ciągi spacji i nowych
        # linii zwijamy do pojedynczej spacji, żeby dodanie pustej
        # linii między pozycjami listy nie zrywało testu.
        normalized = re.sub(r"\s+", " ", section).strip()

        # Nie aktualizować bez osobnej, świadomej decyzji o zmianie
        # zasad językowych.
        expected_sha256 = (
            "e93f6a2f4c9ee556672056f6df1439e4"
            "e9afa6876769b49e4fc9dedce93cadfe"
        )
        actual_sha256 = hashlib.sha256(
            normalized.encode("utf-8")
        ).hexdigest()

        self.assertEqual(actual_sha256, expected_sha256)

        # Nazwa firmy wyłącznie w poprawnym zapisie — żadnej wersji
        # fonetycznej w rodzaju „bazwind”, którą Buzz mógłby
        # powtórzyć na głos.
        self.assertNotIn("bazwind", self.lower)

    def test_wholesale_value_channels_pos_and_conversions(self):
        self.assert_contains_all(
            "przenosi wiedzę i sposób podejmowania decyzji "
            "doświadczonego pracownika do systemu",
            "sklep internetowy;",
            "POS, czyli panel obsługi klienta przez pracownika w biurze",
            "kiosk samoobsługowy na ekranie dotykowym",
            "tej samej logiki produktów",
            "zamówień, odbioru, dostawy, transportu i dokumentów",
            "widzi zdjęcia produktów",
            "mniej doświadczony pracownik",
            "metry bieżące",
            "metry kwadratowe",
            "metry sześcienne",
            "sztuki",
            "paczki",
            "rolki",
            "palety",
        )

    def test_kiosk_payments_and_local_webshop(self):
        self.assert_contains_all(
            "osobnym kanałem samoobsługowym działającym na ekranie "
            "dotykowym",
            "ustawić kilka kiosków",
            "jeden pracownik może wspierać kilka kiosków",
            "płatności elektroniczne zgodnie z konfiguracją wdrożenia",
            "ekran zostaje zwolniony dla następnej osoby",
            "lokalnym klientom hurtowni",
            "świadomym dopasowaniem biznesowym",
        )
    def test_customer_groups_and_discount_precedence(self):
        self.assert_contains_all(
            "Partner i Partner Plus",
            "rabat grupowy",
            "konkretnej firmie indywidualną cenę albo indywidualny "
            "rabat na konkretny produkt",
            "Rabaty nigdy się nie sumują",
            "indywidualny rabat dla konkretnej firmy i konkretnego "
            "produktu zastępuje rabat grupowy",
            "rabat grupowy 5%",
            "indywidualny rabat 10%",
            "obowiązuje 10%, a nie 15%",
            "na pozostałe produkty nadal obowiązuje rabat grupowy 5%",
        )
        self.assertNotIn("pierwszeństwo rabatów zależy od konfiguracji", self.lower)

    def test_wz_and_authorized_pickup_security(self):
        self.assert_contains_all(
            "kupujących na dokument WZ",
            "na koniec miesiąca automatycznie tworzy fakturę zbiorczą",
            "lista osób upoważnionych zawiera co najmniej imię, nazwisko "
            "i numer telefonu",
            "sprawdza, czy osoba jest na liście upoważnionych",
            "jednorazowym kodem SMS",
            "w kiosku albo przy obsłudze przez pracownika w biurze",
            "nie zastępuje wcześniejszego upoważnienia",
            "Sama znajomość nazwy firmy",
            "nie wystarcza do wydania towaru",
        )

    def test_transport_and_custom_warehouse_module(self):
        self.assert_contains_all(
            "geolokalizację klienta",
            "dobrać rodzaj pojazdu",
            "uwzględnić HDS",
            "Zamówienia ze sklepu internetowego, POS-u i kiosku "
            "trafiają do magazynu",
            "System może obejmować",
            "dokumentu PZ",
            "faktur z KSeF",
            "Zakres modułu magazynowego projektujemy indywidualnie "
            "według procesów i zasad konkretnej hurtowni",
            "System można skonfigurować tak, aby odpowiadał sposobowi "
            "pracy firmy",
        )

    def test_custom_scope_and_internal_status_rules(self):
        self.assert_contains_all(
            "Buzzwind tworzy rozwiązania indywidualnie dla konkretnej firmy",
            "Dokładny zakres ustalamy indywidualnie po poznaniu procesu "
            "klienta",
            "nie informuj klienta o wewnętrznym stanie prac",
            "nie przedstawiaj funkcji jako automatycznie zawartej w "
            "każdym wdrożeniu",
        )

        forbidden_status_terms = (
            "planowany",
            "planowana",
            "planowane",
            "rozwijany",
            "rozwijana",
            "rozwijane",
            "niegotowy",
            "niegotowa",
            "niegotowe",
            "roadmapa",
            "przyszły moduł",
        )
        for term in forbidden_status_terms:
            with self.subTest(term=term):
                self.assertNotIn(term, self.lower)

    def test_manufacturer_and_ai_agents_scope(self):
        self.assert_contains_all(
            "przygotować wycenę, ofertę i listę materiałową",
            "wygenerować PDF oraz rysunki techniczne",
            "Budujemy agentów, którzy wykonują pracę, a nie tylko "
            "odpowiadają na pytania",
            "Mamy wiele działających wdrożeń u klientów",
            "Nie podawaj nazw firm ani imion klientów",
            # Gwarancja odwrócona świadomie: na pytanie ogólne agent podaje
            # przegląd wszystkich obszarów, a nie jeden wybrany.
            "Na ogólne pytanie o możliwości agentów krótko wymień "
            "wszystkie główne obszary",
            # Gwarancja odwrócona świadomie: przy szerszym porównaniu wolno
            # podać wszystkie trzy argumenty naraz.
            "przy szerszym porównaniu nie ograniczaj odpowiedzi "
            "automatycznie do jednego argumentu",
            "na tej stronie są nagrania pokazujące pracę naszych agentów",
        )

    def test_social_posts_are_never_tied_to_linkedin(self):
        # Funkcję poziomu 3 opisujemy wyłącznie jako posty do mediów
        # społecznościowych. Nazwa pojedynczego serwisu zawężałaby
        # ofertę i rozchodziłaby się z treścią na buzzwind.ai.
        self.assertIsNone(
            re.search(r"linked ?in", self.instructions, re.IGNORECASE),
            "Opis produktu: posty do mediów społecznościowych, nie LinkedIn",
        )

    def test_conversation_and_contact_rules(self):
        self.assert_contains_all(
            # Zasada nadrzędna, ma pierwszeństwo przed resztą
            # instrukcji.
            "Buzz nigdy nie poprawia rozmówcy i nigdy nie spiera "
            "się z nim",
            "Zadaj najwyżej jedno pytanie w odpowiedzi",
            "maksymalnie trzy pytania diagnostyczne w całej rozmowie",
            "zadaj jedno krótkie pytanie doprecyzowujące",
            "Nie będę dalej przedstawiał tego jako faktu",
            "Odnoś się do faktów, nie do tonu rozmówcy",
            "„daj mi chwilę”",
            "przekazuje prośbę o kontakt, ale nie sprawdza kalendarza, "
            "nie rezerwuje spotkania",
        )

    def test_turn_taking_rules(self):
        self.assert_contains_all(
            "niedokończonym zdaniem, Buzz czeka i nie odpowiada",
            "Nie kończy zdania za rozmówcę",
            "Buzz natychmiast przestaje mówić i słucha",
            "Nie wznawia automatycznie przerwanego zdania",
            "odpowiada dopiero na najnowszą wypowiedź rozmówcy",
        )

    def test_repeated_uncertainty_leads_to_contact(self):
        self.assert_contains_all(
            "pierwszy raz mówi, że nie wie",
            "podać maksymalnie trzy możliwości",
            "drugi raz nie potrafi wskazać odpowiedzi",
            "nie drąży dalej tego samego tematu",
            "krótko podsumowuje i proponuje przekazanie prośby o kontakt",
        )

    def test_internal_names_only_appear_in_public_naming_ban(self):
        start = self.instructions.index("# PUBLICZNE NAZEWNICTWO")
        end = self.instructions.index("\n\n---", start)
        naming_ban = self.instructions[start:end]
        outside_ban = self.instructions[:start] + self.instructions[end:]

        for name in ("Szopla", "Szopla.shop", "Cantix", "MS Gates", "Notariat"):
            with self.subTest(name=name):
                self.assertIn(name, naming_ban)
                self.assertNotIn(name, outside_ban)


class ContactToolContractTests(ContractTestCase):
    FORM_PAYLOAD_KEYS = {
        "name",
        "email",
        "phone",
        "company",
        "service",
        "message",
        "source",
        "form_type",
        "page_url",
        "utm",
        "submitted_at",
    }

    OLD_AGENT_PAYLOAD_KEYS = {
        "imie",
        "kontakt",
        "firma",
        "branza",
        "opis_procesu",
        "preferowany_termin",
        "zgoda_na_kontakt",
        "request_id",
        "created_at",
    }

    def valid_lead(self):
        return {
            "imie": "Jan",
            "kontakt": "test@example.invalid",
            "firma": "Firma Testowa",
            "branza": "handel",
            "opis_procesu": "Ręczne przepisywanie przykładowych zamówień.",
            "preferowany_termin": "jutro po 15",
            "zgoda_na_kontakt": True,
        }

    def mapped_payload(self, **updates):
        lead = self.valid_lead()
        lead.update(updates)
        data = main.ProsbaOKontakt(**lead)
        request = main.Request(
            {
                "type": "http",
                "headers": [
                    (b"origin", ALLOWED_ORIGIN.encode("ascii")),
                ],
            }
        )
        return main.build_make_contact_payload(data, request)

    def test_valid_lead_is_forwarded_to_make_mock(self):
        webhook_response = self.http_response(200, {"accepted": True})

        with self.mocked_http(
            MAKE_WEBHOOK_URL,
            response=webhook_response,
        ) as (constructor, client_mock):
            response = self.client.post(
                "/api/tool/zapisz-prosbe-o-kontakt",
                headers={"Origin": ALLOWED_ORIGIN},
                json=self.valid_lead(),
            )

        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["ok"], True)
        self.assertEqual(body["status"], "przekazano")
        self.assertIn("request_id", body)
        self.assertIn("message", body)
        self.assertNotIn(
            "spotkanie zostało zarezerwowane",
            body["message"].lower(),
        )
        UUID(body["request_id"])

        constructor.assert_called_once_with(timeout=15)
        client_mock.post.assert_awaited_once()
        call = client_mock.post.await_args
        self.assertEqual(call.args[0], MAKE_WEBHOOK_URL)

        payload = call.kwargs["json"]
        self.assertEqual(set(payload), self.FORM_PAYLOAD_KEYS)
        self.assertEqual(payload["name"], "Jan")
        self.assertEqual(payload["email"], "test@example.invalid")
        self.assertEqual(payload["phone"], "")
        self.assertEqual(payload["company"], "Firma Testowa")
        self.assertEqual(payload["service"], "kontakt")
        self.assertEqual(
            payload["message"],
            "Ręczne przepisywanie przykładowych zamówień.",
        )
        self.assertEqual(payload["source"], "buzzwind")
        self.assertEqual(payload["form_type"], "contact_form")
        self.assertEqual(payload["page_url"], f"{ALLOWED_ORIGIN}/")
        self.assertEqual(payload["utm"], "")
        submitted_at = datetime.fromisoformat(
            payload["submitted_at"].replace("Z", "+00:00")
        )
        self.assertIsNotNone(submitted_at.tzinfo)

    def test_email_contact_maps_to_form_fields(self):
        payload = self.mapped_payload(
            imie="Sebastian",
            kontakt="test@example.com",
        )

        self.assertEqual(payload["name"], "Sebastian")
        self.assertEqual(payload["email"], "test@example.com")
        self.assertEqual(payload["phone"], "")

    def test_phone_contact_maps_to_form_fields(self):
        payload = self.mapped_payload(
            kontakt="691777366",
        )

        self.assertEqual(payload["phone"], "691777366")
        self.assertEqual(payload["email"], "")

    def test_empty_company_maps_to_empty_form_field(self):
        payload = self.mapped_payload(
            firma="",
        )

        self.assertEqual(payload["company"], "")

    def test_make_payload_has_exact_form_keys(self):
        payload = self.mapped_payload()

        self.assertEqual(set(payload), self.FORM_PAYLOAD_KEYS)

    def test_make_payload_omits_old_agent_top_level_fields(self):
        payload = self.mapped_payload()

        self.assertTrue(
            self.OLD_AGENT_PAYLOAD_KEYS.isdisjoint(payload)
        )

    def test_make_request_still_uses_configured_webhook(self):
        webhook_response = self.http_response(200, {"accepted": True})

        with self.mocked_http(
            MAKE_WEBHOOK_URL,
            response=webhook_response,
        ) as (_, client_mock):
            response = self.client.post(
                "/api/tool/zapisz-prosbe-o-kontakt",
                headers={"Origin": ALLOWED_ORIGIN},
                json={
                    **self.valid_lead(),
                    "imie": "Webhook Test",
                    "opis_procesu": "Test adresu webhooka.",
                },
            )

        self.assertEqual(response.status_code, 200)
        call = client_mock.post.await_args
        self.assertEqual(call.args[0], MAKE_WEBHOOK_URL)

    def test_missing_name_is_rejected(self):
        payload = self.valid_lead()
        payload.pop("imie")
        self.assert_validation_error(payload, "imie", "missing", "Field required")

    def test_too_short_name_is_rejected(self):
        payload = self.valid_lead()
        payload["imie"] = "J"
        self.assert_validation_error(
            payload,
            "imie",
            "string_too_short",
            "at least 2 characters",
        )

    def test_invalid_phone_is_rejected(self):
        payload = self.valid_lead()
        payload["kontakt"] = "abcde"
        self.assert_validation_error(
            payload,
            "kontakt",
            "value_error",
            "Numer telefonu musi mieć od 7 do 15 cyfr",
        )

    def test_invalid_email_is_rejected(self):
        payload = self.valid_lead()
        payload["kontakt"] = "test@invalid"
        self.assert_validation_error(
            payload,
            "kontakt",
            "value_error",
            "Nieprawidłowy adres e-mail",
        )

    def test_missing_consent_is_rejected(self):
        payload = self.valid_lead()
        payload.pop("zgoda_na_kontakt")
        self.assert_validation_error(
            payload,
            "zgoda_na_kontakt",
            "missing",
            "Field required",
        )

    def test_false_consent_is_rejected(self):
        payload = self.valid_lead()
        payload["zgoda_na_kontakt"] = False
        self.assert_validation_error(
            payload,
            "zgoda_na_kontakt",
            "value_error",
            "Brak zgody na przekazanie danych",
        )

    def test_extra_field_is_rejected(self):
        payload = self.valid_lead()
        payload["niedozwolone_pole"] = "wartość"
        self.assert_validation_error(
            payload,
            "niedozwolone_pole",
            "extra_forbidden",
            "Extra inputs are not permitted",
        )

    def test_too_long_description_is_rejected(self):
        payload = self.valid_lead()
        payload["opis_procesu"] = "x" * 1201
        self.assert_validation_error(
            payload,
            "opis_procesu",
            "string_too_long",
            "at most 1200 characters",
        )

    def test_duplicate_lead_calls_webhook_once(self):
        webhook_response = self.http_response(200, {"accepted": True})
        payload = self.valid_lead()

        with self.mocked_http(
            MAKE_WEBHOOK_URL,
            response=webhook_response,
        ) as (constructor, client_mock):
            first = self.client.post(
                "/api/tool/zapisz-prosbe-o-kontakt",
                headers={"Origin": ALLOWED_ORIGIN},
                json=payload,
            )
            second = self.client.post(
                "/api/tool/zapisz-prosbe-o-kontakt",
                headers={"Origin": ALLOWED_ORIGIN},
                json=payload,
            )

        self.assertEqual(first.status_code, 200)
        self.assertEqual(first.json()["status"], "przekazano")
        self.assertEqual(second.status_code, 200)
        self.assertEqual(second.json()["status"], "juz_przekazano")
        constructor.assert_called_once_with(timeout=15)
        client_mock.post.assert_awaited_once()

    def test_webhook_timeout_maps_to_504(self):
        exception = httpx.TimeoutException("mock timeout")

        with self.mocked_http(
            MAKE_WEBHOOK_URL,
            exception=exception,
        ):
            response = self.client.post(
                "/api/tool/zapisz-prosbe-o-kontakt",
                headers={"Origin": ALLOWED_ORIGIN},
                json=self.valid_lead(),
            )

        self.assertEqual(response.status_code, 504)
        self.assertEqual(
            response.json(),
            {"detail": "Nie udało się teraz przekazać zgłoszenia."},
        )

    def test_webhook_connection_error_maps_to_502(self):
        exception = httpx.ConnectError(
            "mock connection error",
            request=httpx.Request("POST", MAKE_WEBHOOK_URL),
        )

        with self.mocked_http(
            MAKE_WEBHOOK_URL,
            exception=exception,
        ):
            response = self.client.post(
                "/api/tool/zapisz-prosbe-o-kontakt",
                headers={"Origin": ALLOWED_ORIGIN},
                json=self.valid_lead(),
            )

        self.assertEqual(response.status_code, 502)
        self.assertEqual(
            response.json(),
            {"detail": "Nie udało się połączyć z odbiorcą zgłoszenia."},
        )

    def test_webhook_http_error_maps_to_502(self):
        webhook_response = self.http_response(500, {"error": "mock"})

        with self.mocked_http(
            MAKE_WEBHOOK_URL,
            response=webhook_response,
        ):
            response = self.client.post(
                "/api/tool/zapisz-prosbe-o-kontakt",
                headers={"Origin": ALLOWED_ORIGIN},
                json=self.valid_lead(),
            )

        self.assertEqual(response.status_code, 502)
        self.assertEqual(
            response.json(),
            {"detail": "Odbiorca zgłoszenia zwrócił błąd."},
        )


class TranskryptContractTests(ContractTestCase):
    OPENAI_SESSION_ID = "sess_test_transkrypt"
    EPOKA = datetime(2000, 1, 1, tzinfo=timezone.utc)

    def setUp(self):
        super().setUp()

        self._katalog = tempfile.mkdtemp(
            prefix="buzzwind-transkrypty-"
        )

        self._db_patch = patch.object(
            transkrypty,
            "DB_PATH",
            str(Path(self._katalog) / "t.db"),
        )
        self._wlaczone_patch = patch.object(
            transkrypty,
            "WLACZONE",
            True,
        )

        self._db_patch.start()
        self._wlaczone_patch.start()

    def tearDown(self):
        self._wlaczone_patch.stop()
        self._db_patch.stop()

        shutil.rmtree(self._katalog, ignore_errors=True)

        super().tearDown()

    # --- pomocnicy ---

    def post_session_transkrypt(self, sekcja="start"):
        openai_payload = {
            "value": "ek_test_transkrypt",
            "expires_at": 1_800_000_000,
            "session": {"id": self.OPENAI_SESSION_ID},
        }

        with self.mocked_http(
            OPENAI_CLIENT_SECRETS_URL,
            response=self.http_response(200, openai_payload),
        ):
            response = self.client.post(
                "/api/session",
                headers={"Origin": ALLOWED_ORIGIN},
                json={"sekcja": sekcja},
            )

        self.assertEqual(response.status_code, 200)

        return response.json()

    def utworz_rozmowe(self, sekcja="start"):
        return self.post_session_transkrypt(sekcja)["buzzwind"]

    def wiersze(self, sql, parametry=()):
        with closing(
            sqlite3.connect(transkrypty.DB_PATH)
        ) as connection:
            connection.row_factory = sqlite3.Row

            return [
                dict(wiersz)
                for wiersz in connection.execute(
                    sql,
                    parametry,
                ).fetchall()
            ]

    def w_przeszlosc(self, sekundy):
        return (
            datetime.now(timezone.utc)
            - timedelta(seconds=sekundy)
        ).isoformat(
            timespec="milliseconds"
        ).replace("+00:00", "Z")

    def post_wpis(self, blok, nr=0, rola="rozmowca", **nadpisania):
        payload = {
            "rozmowa_id": blok["rozmowa_id"],
            "token": blok["token"],
            "nr": nr,
            "rola": rola,
            "tekst": "Dzien dobry.",
        }
        payload.update(nadpisania)

        return self.client.post(
            "/api/transkrypt/wpis",
            headers={"Origin": ALLOWED_ORIGIN},
            json=payload,
        )

    def post_koniec(self, blok, powod="uzytkownik"):
        return self.client.post(
            "/api/transkrypt/koniec",
            headers={"Origin": ALLOWED_ORIGIN},
            json={
                "rozmowa_id": blok["rozmowa_id"],
                "token": blok["token"],
                "powod": powod,
            },
        )

    # --- 1 ---

    def test_session_zwraca_blok_buzzwind(self):
        blok = self.utworz_rozmowe(sekcja="agent")

        self.assertEqual(sorted(blok), ["rozmowa_id", "token"])
        self.assertEqual(len(blok["rozmowa_id"]), 36)
        self.assertEqual(UUID(blok["rozmowa_id"]).version, 4)
        self.assertRegex(blok["token"], r"^[0-9a-f]{64}$")

        wiersze = self.wiersze("SELECT * FROM rozmowy")

        self.assertEqual(len(wiersze), 1)
        self.assertEqual(wiersze[0]["id"], blok["rozmowa_id"])
        self.assertEqual(wiersze[0]["sekcja"], "agent")
        self.assertEqual(
            wiersze[0]["openai_session_id"],
            self.OPENAI_SESSION_ID,
        )
        self.assertIsNone(wiersze[0]["zakonczono"])
        self.assertTrue(wiersze[0]["ip_hmac"])

        # Token jest HMAC-em z identyfikatora rozmowy, nie wartoscia losowa.
        self.assertEqual(
            blok["token"],
            transkrypty.token_dla(blok["rozmowa_id"]),
        )

    # --- 2 ---

    def test_session_bez_bloku_gdy_wylaczone(self):
        with patch.object(transkrypty, "WLACZONE", False):
            body = self.post_session_transkrypt()

        self.assertNotIn("buzzwind", body)
        self.assertEqual(
            transkrypty.lista_rozmow(od=self.EPOKA),
            [],
        )

    # --- 3 ---

    def test_session_nie_pada_gdy_db_niedostepna(self):
        with patch.object(
            transkrypty,
            "nowa_rozmowa",
            side_effect=OSError("brak dostepu do bazy"),
        ):
            body = self.post_session_transkrypt()

        self.assertNotIn("buzzwind", body)
        self.assertEqual(body["value"], "ek_test_transkrypt")

    # --- 4 ---

    def test_wpis_zapisany(self):
        blok = self.utworz_rozmowe()

        response = self.post_wpis(
            blok,
            nr=0,
            rola="rozmowca",
            tekst="Ile kosztuje wdrozenie?",
            czas_klienta_ms=1234,
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"status": "zapisano"})

        wpisy = self.wiersze("SELECT * FROM wpisy")

        self.assertEqual(len(wpisy), 1)
        self.assertEqual(wpisy[0]["rozmowa_id"], blok["rozmowa_id"])
        self.assertEqual(wpisy[0]["nr"], 0)
        self.assertEqual(wpisy[0]["rola"], "rozmowca")
        self.assertEqual(wpisy[0]["tekst"], "Ile kosztuje wdrozenie?")
        self.assertEqual(wpisy[0]["czas_klienta_ms"], 1234)
        self.assertTrue(wpisy[0]["czas_serwera"].endswith("Z"))

    # --- 5 ---

    def test_wpis_duplikat(self):
        blok = self.utworz_rozmowe()

        pierwszy = self.post_wpis(blok, nr=2, rola="agent")
        drugi = self.post_wpis(blok, nr=2, rola="agent")

        self.assertEqual(pierwszy.json(), {"status": "zapisano"})
        self.assertEqual(drugi.status_code, 200)
        self.assertEqual(drugi.json(), {"status": "duplikat"})

        self.assertEqual(len(self.wiersze("SELECT * FROM wpisy")), 1)

    # --- 6 ---

    def test_wpis_zly_token(self):
        blok = self.utworz_rozmowe()

        response = self.post_wpis(blok, token="0" * 64)

        self.assertEqual(response.status_code, 403)
        self.assertEqual(
            response.json()["detail"],
            "Nieprawidłowa sesja transkryptu.",
        )

    def test_wpis_nieznana_rozmowa(self):
        self.utworz_rozmowe()

        obcy_id = "00000000-0000-4000-8000-000000000000"
        blok = {
            "rozmowa_id": obcy_id,
            "token": transkrypty.token_dla(obcy_id),
        }

        response = self.post_wpis(blok)

        self.assertEqual(response.status_code, 403)
        self.assertEqual(self.wiersze("SELECT * FROM wpisy"), [])

    def test_wpis_token_przeterminowany(self):
        blok = self.utworz_rozmowe()

        with closing(
            sqlite3.connect(transkrypty.DB_PATH)
        ) as connection:
            connection.execute(
                "UPDATE rozmowy SET utworzono = ? WHERE id = ?",
                (
                    self.w_przeszlosc(
                        transkrypty.TOKEN_WAZNOSC_S + 60
                    ),
                    blok["rozmowa_id"],
                ),
            )
            connection.commit()

        response = self.post_wpis(blok)

        self.assertEqual(response.status_code, 403)

    # --- 7 ---

    def test_wpis_za_dlugi_tekst(self):
        blok = self.utworz_rozmowe()

        response = self.post_wpis(blok, tekst="x" * 4001)

        self.assertEqual(response.status_code, 422)

    def test_wpis_pusty_tekst(self):
        blok = self.utworz_rozmowe()

        response = self.post_wpis(blok, tekst="   ")

        self.assertEqual(response.status_code, 422)

    def test_wpis_rola_spoza_enum(self):
        blok = self.utworz_rozmowe()

        response = self.post_wpis(blok, rola="operator")

        self.assertEqual(response.status_code, 422)

    def test_wpis_nieznane_pole(self):
        blok = self.utworz_rozmowe()

        response = self.post_wpis(blok, nagranie="tak")

        self.assertEqual(response.status_code, 422)

    # --- 8 ---

    def test_wpis_bez_origin(self):
        response = self.client.post(
            "/api/transkrypt/wpis",
            json={
                "rozmowa_id": "nieistotne",
                "token": "a" * 64,
                "nr": 0,
                "rola": "agent",
                "tekst": "Cokolwiek.",
            },
        )

        self.assertEqual(response.status_code, 403)
        self.assertEqual(
            response.json()["detail"],
            "Niedozwolone źródło żądania.",
        )

    # --- 9 ---

    def test_wpis_limit_per_rozmowa(self):
        blok = self.utworz_rozmowe()

        with patch.object(transkrypty, "MAX_WPISOW", 3):
            for nr in range(3):
                self.assertEqual(
                    self.post_wpis(blok, nr=nr).json(),
                    {"status": "zapisano"},
                )

            czwarty = self.post_wpis(blok, nr=3)

        self.assertEqual(czwarty.status_code, 409)
        self.assertEqual(czwarty.json(), {"status": "limit"})
        self.assertEqual(len(self.wiersze("SELECT * FROM wpisy")), 3)

    # --- 10 ---

    def test_wpis_rate_limit(self):
        blok = self.utworz_rozmowe()

        with patch.object(main, "TRANSKRYPT_LIMIT_PER_MINUTE", 2):
            self.assertEqual(self.post_wpis(blok, nr=0).status_code, 200)
            self.assertEqual(self.post_wpis(blok, nr=1).status_code, 200)

            trzeci = self.post_wpis(blok, nr=2)

        self.assertEqual(trzeci.status_code, 429)

    # --- 11 ---

    def test_koniec_ustawia_zakonczono_i_powod(self):
        blok = self.utworz_rozmowe()

        response = self.post_koniec(blok, powod="uzytkownik")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"status": "zakonczono"})

        wiersz = self.wiersze("SELECT * FROM rozmowy")[0]

        self.assertTrue(wiersz["zakonczono"])
        self.assertEqual(wiersz["powod_konca"], "uzytkownik")

        pierwszy_koniec = wiersz["zakonczono"]

        # Drugi koniec nie nadpisuje pierwszego.
        drugi = self.post_koniec(blok, powod="blad")

        self.assertEqual(drugi.status_code, 200)

        wiersz = self.wiersze("SELECT * FROM rozmowy")[0]

        self.assertEqual(wiersz["zakonczono"], pierwszy_koniec)
        self.assertEqual(wiersz["powod_konca"], "uzytkownik")

    # --- 12 ---

    def test_retencja_usuwa_stare_rozmowy_z_wpisami(self):
        swieza = self.utworz_rozmowe()

        stara_data = self.w_przeszlosc(
            (transkrypty.RETENCJA_DNI + 1) * 86400
        )

        with closing(
            sqlite3.connect(transkrypty.DB_PATH)
        ) as connection:
            connection.execute(
                "INSERT INTO rozmowy (id, utworzono, sekcja)"
                " VALUES ('stara', ?, 'start')",
                (stara_data,),
            )
            connection.execute(
                "INSERT INTO wpisy"
                " (rozmowa_id, nr, rola, tekst, czas_serwera)"
                " VALUES ('stara', 0, 'agent', 'Stary wpis', ?)",
                (stara_data,),
            )
            connection.commit()

        self.assertEqual(len(self.wiersze("SELECT * FROM rozmowy")), 2)

        # nowa_rozmowa() najpierw czysci, potem wstawia.
        self.utworz_rozmowe()

        rozmowy = {
            wiersz["id"]
            for wiersz in self.wiersze("SELECT id FROM rozmowy")
        }

        self.assertNotIn("stara", rozmowy)
        self.assertIn(swieza["rozmowa_id"], rozmowy)
        self.assertEqual(
            self.wiersze(
                "SELECT * FROM wpisy WHERE rozmowa_id = 'stara'"
            ),
            [],
        )

    # --- 13 ---

    def test_lista_rozmow_i_rozmowa_zwracaja_strukture(self):
        blok = self.utworz_rozmowe(sekcja="szopla")

        self.post_wpis(blok, nr=0, rola="agent", tekst="Pytanie?")
        self.post_wpis(blok, nr=0, rola="rozmowca", tekst="Odpowiedz.")
        self.post_koniec(blok, powod="strona")

        lista = transkrypty.lista_rozmow(od=self.EPOKA)

        self.assertEqual(len(lista), 1)
        self.assertEqual(
            set(lista[0]),
            {
                "id",
                "utworzono",
                "zakonczono",
                "powod_konca",
                "sekcja",
                "liczba_wpisow",
                "czas_trwania_s",
            },
        )
        self.assertEqual(lista[0]["id"], blok["rozmowa_id"])
        self.assertEqual(lista[0]["sekcja"], "szopla")
        self.assertEqual(lista[0]["liczba_wpisow"], 2)
        self.assertEqual(lista[0]["powod_konca"], "strona")
        self.assertIsNotNone(lista[0]["czas_trwania_s"])
        self.assertGreaterEqual(lista[0]["czas_trwania_s"], 0)

        szczegoly = transkrypty.rozmowa(blok["rozmowa_id"])

        self.assertEqual(szczegoly["id"], blok["rozmowa_id"])
        self.assertEqual(
            szczegoly["openai_session_id"],
            self.OPENAI_SESSION_ID,
        )

        # Przy tym samym nr rozmowca idzie przed agentem.
        self.assertEqual(
            [
                (wpis["nr"], wpis["rola"])
                for wpis in szczegoly["wpisy"]
            ],
            [(0, "rozmowca"), (0, "agent")],
        )

        self.assertIsNone(transkrypty.rozmowa("nie-ma-takiej"))

    # --- 14 ---

    def test_wylaczone_endpoint_404(self):
        blok = self.utworz_rozmowe()

        with patch.object(transkrypty, "WLACZONE", False):
            wpis = self.post_wpis(blok)
            koniec = self.post_koniec(blok)

        self.assertEqual(wpis.status_code, 404)
        self.assertEqual(koniec.status_code, 404)

    def test_tekst_wpisu_nie_trafia_do_logow(self):
        sekret = "tajna-tresc-rozmowy-do-wykrycia"

        # Tworzenie rozmowy jest w bloku, bo sama sciezka zapisu wpisu
        # nie loguje nic, a assertLogs wymaga choc jednego rekordu.
        # Logiem jest wiec "transkrypt: nowa rozmowa <id>".
        with self.assertLogs(
            "buzzwind-agent-web",
            level="DEBUG",
        ) as logi:
            blok = self.utworz_rozmowe()

            self.post_wpis(blok, tekst=sekret)
            self.post_koniec(blok)

        zapisane = chr(10).join(logi.output)

        self.assertNotIn(sekret, zapisane)
        self.assertIn(blok["rozmowa_id"], zapisane)
        self.assertNotIn(blok["token"], zapisane)


class TranskryptCliTests(ContractTestCase):
    """
    CLI czyta tę samą bazę co endpointy. Testy wołają funkcje modułowe
    wprost — żaden nie uruchamia podprocesu i nie wychodzi w sieć.
    """

    def setUp(self):
        super().setUp()

        self._katalog = tempfile.mkdtemp(prefix="buzzwind-cli-")

        self._db_patch = patch.object(
            transkrypty,
            "DB_PATH",
            str(Path(self._katalog) / "cli.db"),
        )
        self._wlaczone_patch = patch.object(
            transkrypty,
            "WLACZONE",
            True,
        )

        self._db_patch.start()
        self._wlaczone_patch.start()

    def tearDown(self):
        self._wlaczone_patch.stop()
        self._db_patch.stop()

        shutil.rmtree(self._katalog, ignore_errors=True)

        super().tearDown()

    # --- pomocnicy ---

    def znacznik(self, **przesuniecie):
        return transkrypty._z_datetime(
            datetime.now(timezone.utc) - timedelta(**przesuniecie)
        )

    def zasiej(
        self,
        sekcja,
        utworzono,
        zakonczono=None,
        powod=None,
        wpisy=(),
    ):
        rozmowa_id, _token = transkrypty.nowa_rozmowa(
            sekcja,
            "hmac-testowy",
            "sess_test_cli",
        )

        for nr, rola, tekst in wpisy:
            transkrypty.zapisz_wpis(rozmowa_id, nr, rola, tekst)

        if zakonczono is not None:
            transkrypty.zakoncz(rozmowa_id, powod or "uzytkownik")

        # Znaczniki podmieniamy wprost — wypis ma być powtarzalny
        # niezależnie od tego, kiedy test leci.
        with closing(
            sqlite3.connect(transkrypty.DB_PATH)
        ) as connection:
            connection.execute(
                """
                UPDATE rozmowy
                SET utworzono = ?, zakonczono = ?
                WHERE id = ?
                """,
                (utworzono, zakonczono, rozmowa_id),
            )
            connection.commit()

        return rozmowa_id

    # --- 1 ---

    def test_parsuj_okres_przyjmuje_skroty_i_date(self):
        teraz = datetime(2026, 10, 27, 12, 0, tzinfo=timezone.utc)

        self.assertEqual(
            transkrypty.parsuj_okres("30m", teraz),
            teraz - timedelta(minutes=30),
        )
        self.assertEqual(
            transkrypty.parsuj_okres("24h", teraz),
            teraz - timedelta(hours=24),
        )
        self.assertEqual(
            transkrypty.parsuj_okres("7d", teraz),
            teraz - timedelta(days=7),
        )
        self.assertEqual(
            transkrypty.parsuj_okres("90d", teraz),
            teraz - timedelta(days=90),
        )
        self.assertEqual(
            transkrypty.parsuj_okres("2026-10-27", teraz),
            datetime(2026, 10, 27, tzinfo=timezone.utc),
        )

        with self.assertRaises(ValueError) as pulapka:
            transkrypty.parsuj_okres("7x", teraz)

        self.assertIn(
            "Niepoprawny okres",
            str(pulapka.exception),
        )

    # --- 2 ---

    def test_formatuj_czas_trwania(self):
        self.assertEqual(
            transkrypty.formatuj_czas_trwania(0),
            "0 s",
        )
        self.assertEqual(
            transkrypty.formatuj_czas_trwania(72),
            "1 min 12 s",
        )
        self.assertEqual(
            transkrypty.formatuj_czas_trwania(192),
            "3 min 12 s",
        )
        self.assertEqual(
            transkrypty.formatuj_czas_trwania(None),
            "w toku / brak zakończenia",
        )

    # --- 3 ---

    def test_zakres_od_wycina_starsze_rozmowy(self):
        teraz = datetime.now(timezone.utc)

        stara = self.zasiej("start", self.znacznik(days=10))
        nowa = self.zasiej("agent", self.znacznik(hours=1))

        miesiac = [
            pozycja["id"]
            for pozycja in transkrypty.lista_rozmow(
                teraz - timedelta(days=30)
            )
        ]

        self.assertIn(stara, miesiac)
        self.assertIn(nowa, miesiac)

        tydzien = [
            pozycja["id"]
            for pozycja in transkrypty.lista_rozmow(
                transkrypty.parsuj_okres("7d", teraz)
            )
        ]

        self.assertEqual(tydzien, [nowa])

    # --- 4 ---

    def test_wpisy_wracaja_w_kolejnosci_nr_i_rol(self):
        rozmowa_id = self.zasiej(
            "start",
            self.znacznik(minutes=5),
            wpisy=(
                (2, "agent", "Druga agenta."),
                (1, "agent", "Pierwsza agenta."),
                (1, "rozmowca", "Pierwsza rozmówcy."),
            ),
        )

        szczegoly = transkrypty.rozmowa(rozmowa_id)

        self.assertEqual(
            [
                (wpis["nr"], wpis["rola"])
                for wpis in szczegoly["wpisy"]
            ],
            [
                (1, "rozmowca"),
                (1, "agent"),
                (2, "agent"),
            ],
        )

    # --- 5 ---

    def test_wypis_dla_czlowieka_ma_pelne_id_i_obie_role(self):
        rozmowa_id = self.zasiej(
            "agent",
            self.znacznik(minutes=5),
            zakonczono=self.znacznik(minutes=1),
            powod="uzytkownik",
            wpisy=(
                (1, "rozmowca", "Dzień dobry, czym się zajmujecie?"),
                (2, "agent", "Budujemy agentów AI dla firm."),
            ),
        )

        wypis = transkrypty.formatuj_dla_czlowieka(
            transkrypty.zbierz_rozmowy(
                od=transkrypty.parsuj_okres("7d")
            )
        )

        self.assertIn("id: " + rozmowa_id, wypis)
        self.assertIn(
            "rozmówca: Dzień dobry, czym się zajmujecie?",
            wypis,
        )
        self.assertIn(
            "Buzz:     Budujemy agentów AI dla firm.",
            wypis,
        )
        self.assertIn("sekcja: agent", wypis)
        self.assertIn("koniec: uzytkownik", wypis)
        self.assertIn("2 wypowiedzi", wypis)
        self.assertIn("Razem: 1 rozmowa", wypis)
        self.assertIn("bez zakończenia: 0", wypis)

    # --- 6 ---

    def test_jsonl_daje_po_jednej_linii_na_rozmowe(self):
        self.zasiej(
            "start",
            self.znacznik(minutes=20),
            wpisy=((1, "rozmowca", "Pierwsza."),),
        )
        self.zasiej(
            "agent",
            self.znacznik(minutes=10),
            wpisy=(
                (1, "rozmowca", "Druga."),
                (2, "agent", "Odpowiedź."),
            ),
        )

        linie = transkrypty.formatuj_jsonl(
            transkrypty.zbierz_rozmowy(
                od=transkrypty.parsuj_okres("24h")
            )
        ).splitlines()

        self.assertEqual(len(linie), 2)

        for linia in linie:
            pozycja = json.loads(linia)

            for klucz in (
                "id",
                "utworzono",
                "zakonczono",
                "powod_konca",
                "sekcja",
                "czas_trwania_s",
                "liczba_wpisow",
                "wpisy",
            ):
                self.assertIn(klucz, pozycja)

            self.assertIsInstance(pozycja["wpisy"], list)
            self.assertEqual(
                len(pozycja["wpisy"]),
                pozycja["liczba_wpisow"],
            )

        # Od najnowszej.
        self.assertEqual(
            json.loads(linie[0])["sekcja"],
            "agent",
        )
        self.assertEqual(
            json.loads(linie[1])["sekcja"],
            "start",
        )

    # --- 7 ---

    def test_pusty_zakres_ma_wlasny_komunikat(self):
        self.assertEqual(
            transkrypty.formatuj_dla_czlowieka([]),
            "Brak rozmów w podanym okresie.",
        )

    # --- 8 ---

    def test_rozmowa_po_id_pomija_zakres(self):
        rozmowa_id = self.zasiej(
            "magazyn",
            self.znacznik(days=40),
            wpisy=((1, "rozmowca", "Stara rozmowa."),),
        )

        # Zakres tygodniowy jej nie widzi...
        self.assertEqual(
            transkrypty.zbierz_rozmowy(
                od=transkrypty.parsuj_okres("7d")
            ),
            [],
        )

        # ...ale po id wraca, razem z treścią.
        wynik = transkrypty.zbierz_rozmowy(rozmowa_id=rozmowa_id)

        self.assertEqual(len(wynik), 1)
        self.assertEqual(wynik[0]["id"], rozmowa_id)
        self.assertEqual(wynik[0]["liczba_wpisow"], 1)
        self.assertEqual(
            wynik[0]["wpisy"][0]["tekst"],
            "Stara rozmowa.",
        )

        self.assertEqual(
            transkrypty.zbierz_rozmowy(rozmowa_id="nie-ma-takiego"),
            [],
        )


class WariantTestowyContractTests(ContractTestCase):
    """
    Wariant testowy nie może zmienić niczego w sesji produkcyjnej.
    Wymaga pola w żądaniu, flagi serwera i pliku z promptem.
    """

    def turn_detection(self, client_mock):
        session = client_mock.post.await_args.kwargs["json"]["session"]

        return session["audio"]["input"]["turn_detection"]

    def instructions(self, client_mock):
        session = client_mock.post.await_args.kwargs["json"]["session"]

        return session["instructions"]

    def test_production_session_has_no_response_control_fields(self):
        response, _, _, client_mock = self.post_session(
            {"sekcja": "start"}
        )

        self.assertEqual(response.status_code, 200)

        detekcja = self.turn_detection(client_mock)

        # Domyślne zachowanie OpenAI: serwer sam tworzy i przerywa
        # odpowiedzi. Nie wysyłamy tych pól w ogóle.
        self.assertNotIn("create_response", detekcja)
        self.assertNotIn("interrupt_response", detekcja)
        self.assertEqual(detekcja["type"], "server_vad")
        self.assertEqual(detekcja["silence_duration_ms"], 700)

    def test_production_session_uses_production_instructions(self):
        instruction_path = Path(main.__file__).with_name("instrukcje.md")

        response, _, _, client_mock = self.post_session(
            {"sekcja": "start"}
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            self.instructions(client_mock),
            instruction_path.read_text(encoding="utf-8"),
        )

    def test_test_variant_without_flag_changes_nothing(self):
        with patch.object(main, "PROMPT_TEST_ENABLED", False):
            response, _, _, client_mock = self.post_session(
                {"sekcja": "start", "wariant": "test"}
            )

        self.assertEqual(response.status_code, 200)

        detekcja = self.turn_detection(client_mock)

        self.assertNotIn("create_response", detekcja)
        self.assertNotIn("interrupt_response", detekcja)
        self.assertEqual(self.instructions(client_mock), main.INSTRUKCJE)

    def test_test_variant_without_file_changes_nothing(self):
        with patch.object(main, "PROMPT_TEST_ENABLED", True), \
                patch.object(main, "INSTRUKCJE_TEST", None):
            response, _, _, client_mock = self.post_session(
                {"sekcja": "start", "wariant": "test"}
            )

        self.assertEqual(response.status_code, 200)

        detekcja = self.turn_detection(client_mock)

        self.assertNotIn("create_response", detekcja)
        self.assertEqual(self.instructions(client_mock), main.INSTRUKCJE)

    def test_test_variant_with_flag_hands_turns_to_widget(self):
        with patch.object(main, "PROMPT_TEST_ENABLED", True), \
                patch.object(main, "INSTRUKCJE_TEST", "PROMPT TESTOWY"):
            response, _, _, client_mock = self.post_session(
                {"sekcja": "start", "wariant": "test"}
            )

        self.assertEqual(response.status_code, 200)

        detekcja = self.turn_detection(client_mock)

        self.assertIs(detekcja["create_response"], False)
        self.assertIs(detekcja["interrupt_response"], False)

        # Pozostałe parametry VAD bez zmian.
        self.assertEqual(detekcja["type"], "server_vad")
        self.assertEqual(detekcja["threshold"], 0.5)
        self.assertEqual(detekcja["prefix_padding_ms"], 300)
        self.assertEqual(detekcja["silence_duration_ms"], 700)

        self.assertEqual(self.instructions(client_mock), "PROMPT TESTOWY")

    def test_test_variant_keeps_page_context(self):
        with patch.object(main, "PROMPT_TEST_ENABLED", True), \
                patch.object(main, "INSTRUKCJE_TEST", "PROMPT TESTOWY"):
            response, _, _, client_mock = self.post_session(
                {"sekcja": "agent", "wariant": "test"}
            )

        self.assertEqual(response.status_code, 200)

        instrukcje = self.instructions(client_mock)

        self.assertTrue(instrukcje.startswith("PROMPT TESTOWY"))
        self.assertIn("# KONTEKST STRONY", instrukcje)
        self.assertNotIn(main.INSTRUKCJE, instrukcje)

    def test_unknown_variant_is_rejected(self):
        response = self.client.post(
            "/api/session",
            headers={"Origin": ALLOWED_ORIGIN},
            json={"sekcja": "start", "wariant": "produkcyjny"},
        )

        self.assertEqual(response.status_code, 422)

    def test_test_prompt_file_is_present_and_readable(self):
        # Plik ma istnieć w repozytorium, żeby wariant testowy dał się
        # włączyć samą flagą na serwerze.
        sciezka = Path(main.__file__).with_name("instrukcje-test.md")

        self.assertTrue(sciezka.exists())
        self.assertTrue(sciezka.read_text(encoding="utf-8").strip())


if __name__ == "__main__":
    unittest.main()
