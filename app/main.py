import hashlib
import hmac
import json
import logging
import os
import re
import time
from collections import defaultdict, deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal
from uuid import uuid4

import httpx
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field, field_validator
from starlette.concurrency import run_in_threadpool

from . import transkrypty


# ============================================================
# KONFIGURACJA
# ============================================================

OPENAI_API_KEY = os.environ["OPENAI_API_KEY"]

# Aktualny model można zawsze nadpisać w .env.
REALTIME_MODEL = os.getenv("REALTIME_MODEL", "gpt-realtime-2.1")
REALTIME_VOICE = os.getenv("REALTIME_VOICE", "cedar")


def read_openai_output_mode() -> str:
    value = os.getenv("OPENAI_OUTPUT_MODE", "audio").strip().lower()

    if value not in {"audio", "text"}:
        raise RuntimeError(
            "OPENAI_OUTPUT_MODE musi mieć wartość 'audio' albo 'text'."
        )

    return value


OPENAI_OUTPUT_MODE = read_openai_output_mode()

MAKE_WEBHOOK = os.getenv("MAKE_WEBHOOK", "")

ELEVENLABS_API_KEY = os.getenv("ELEVENLABS_API_KEY", "").strip()
ELEVENLABS_VOICE_ID = os.getenv("ELEVENLABS_VOICE_ID", "").strip()
ELEVENLABS_MODEL_ID = os.getenv(
    "ELEVENLABS_MODEL_ID",
    "eleven_flash_v2_5",
).strip()
ELEVENLABS_LANGUAGE_CODE = os.getenv(
    "ELEVENLABS_LANGUAGE_CODE",
    "pl",
).strip()
ELEVENLABS_OUTPUT_FORMAT = os.getenv(
    "ELEVENLABS_OUTPUT_FORMAT",
    "pcm_24000",
).strip()

ELEVENLABS_TTS_TOKEN_URL = (
    "https://api.elevenlabs.io/"
    "v1/single-use-token/tts_websocket"
)

# Model transkrypcji mowy rozmówcy.
# gpt-transcribe rozpoznaje wypowiedź po zamknięciu tury przez VAD,
# co odpowiada przebiegowi rozmowy głosowej.
TRANSCRIBE_MODEL = os.getenv(
    "TRANSCRIBE_MODEL",
    "gpt-transcribe",
)

# Redukcja szumu wejścia. Filtruje dźwięk zanim trafi do VAD i modelu.
# far_field — mikrofon w pewnej odległości, laptop, głośniki.
# near_field — mikrofon przy ustach, słuchawki.
NOISE_REDUCTION = (
    os.getenv("NOISE_REDUCTION")
    or "far_field"
)

# Techniczny limit długości jednej wypowiedzi agenta, łącznie
# z wywołaniem narzędzia. Liczba od 1 do 4096 albo "inf".
# Instrukcje i tak każą mówić krótko — to zabezpieczenie
# przed monologiem, a nie sposób na zwięzłość.
_max_tokens = os.getenv("MAX_OUTPUT_TOKENS") or "600"

MAX_OUTPUT_TOKENS: int | str = (
    "inf" if _max_tokens.strip().lower() == "inf" else int(_max_tokens)
)

# Nazwy własne padające w rozmowach. Podpowiedź dla modelu
# transkrypcji, żeby nie zamieniał ich na podobnie brzmiące słowa.
SLOWA_KLUCZOWE = [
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

# Sekret do tworzenia prywatnego identyfikatora bezpieczeństwa użytkownika.
# Najlepiej ustawić osobną losową wartość w .env.
SAFETY_ID_SECRET = (
    os.getenv("SAFETY_ID_SECRET")
    or OPENAI_API_KEY
)

# Tokeny rozmowy transkryptu podpisujemy tym samym sekretem.
transkrypty.ustaw_sekret(
    SAFETY_ID_SECRET.encode("utf-8")
)

ALLOWED_ORIGINS = {
    "https://buzzwind.ai",
    "https://www.buzzwind.ai",
    # Strona pokazowa dla firm (/widget/demo.html) jest serwowana
    # z tego samego backendu.
    "https://agent.buzzwind.ai",
}

# Dodatkowe źródła wyłącznie do testów lokalnych.
# Na produkcji zmienna pozostaje nieustawiona, więc zbiór
# powyżej się nie zmienia.
#
# Strona otwarta z dysku wysyła Origin o wartości "null".
# Przejdzie tylko wtedy, gdy "null" zostanie jawnie
# wymienione w EXTRA_ORIGINS.
for _extra_origin in os.getenv("EXTRA_ORIGINS", "").split(","):
    _extra_origin = _extra_origin.strip()

    if _extra_origin:
        ALLOWED_ORIGINS.add(_extra_origin)

SESSION_LIMIT_PER_MINUTE = int(
    os.getenv("SESSION_LIMIT_PER_MINUTE", "8")
)

LEAD_LIMIT_PER_HOUR = int(
    os.getenv("LEAD_LIMIT_PER_HOUR", "6")
)

TTS_TOKEN_LIMIT_PER_MINUTE = 8

TRANSKRYPT_LIMIT_PER_MINUTE = int(
    os.getenv("TRANSKRYPT_LIMIT_PER_MINUTE", "120")
)


# ============================================================
# LOGOWANIE
# ============================================================

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)

log = logging.getLogger("buzzwind-agent-web")


# ============================================================
# INSTRUKCJE AGENTA
# ============================================================

INSTRUKCJE = Path(__file__).with_name("instrukcje.md").read_text(
    encoding="utf-8"
)

# Prompt wariantu testowego. Osobny plik, czytany tylko jeśli istnieje.
# Brak pliku albo brak flagi PROMPT_TEST_ENABLED oznacza, że wariant
# testowy jest niedostępny i każda sesja dostaje prompt produkcyjny.
_SCIEZKA_INSTRUKCJI_TEST = Path(__file__).with_name("instrukcje-test.md")

INSTRUKCJE_TEST: str | None = (
    _SCIEZKA_INSTRUKCJI_TEST.read_text(encoding="utf-8")
    if _SCIEZKA_INSTRUKCJI_TEST.exists()
    else None
)

# Wariant testowy jest publicznie nieosiągalny, dopóki ta zmienna
# nie jest ustawiona. /api/session jest otwarty, więc samo pole
# w żądaniu nie może wystarczyć do przełączenia promptu.
PROMPT_TEST_ENABLED = bool(
    os.getenv("PROMPT_TEST_ENABLED", "").strip()
)

# Tryb pokazowy dla konkretnej firmy. Plik <slug>.json z bazą wiedzy
# i kluczem tworzy skrypt demo.py w lead_scoring; katalog jest
# podmontowany do kontenera tylko do odczytu.
# Słowa podpowiadane transkrypcji w pokazach: branża i okolica,
# z której pochodzą firmy z listy. Bez tego „koło Bydgoszczy”
# potrafiło wyjść jako „Kołobytgorszy”.
DEMO_SLOWA_KLUCZOWE = [
    "pompa ciepła", "pompa gruntowa", "pompa powietrzna", "odwierty",
    "kolektor poziomy", "ogrzewanie podłogowe", "podłogówka",
    "rekuperacja", "fotowoltaika", "klimatyzacja", "styropian grafitowy",
    "Bydgoszcz", "koło Bydgoszczy", "Toruń", "Solec Kujawski",
    "Inowrocław", "Grudziądz", "Nakło", "Białe Błota", "Osielsko",
]

INSTRUKCJE_DEMO = Path(__file__).with_name("instrukcje-demo.md").read_text(
    encoding="utf-8"
)

DEMA_DIR = Path(os.getenv("DEMA_DIR", "/dema"))


# ============================================================
# NARZĘDZIA REALTIME
# ============================================================

NARZEDZIA = [
    {
        "type": "function",
        "name": "zapisz_prosbe_o_kontakt",
        "description": (
            "Przekazuje do Buzzwind prośbę o kontakt. "
            "Nie rezerwuje spotkania i nie potwierdza terminu. "
            "Użyj dopiero po potwierdzeniu telefonu lub e-maila "
            "oraz po jednoznacznej zgodzie rozmówcy "
            "na przekazanie danych."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "imie": {
                    "type": "string",
                    "description": (
                        "Potwierdzone imię rozmówcy."
                    ),
                },
                "kontakt": {
                    "type": "string",
                    "description": (
                        "Potwierdzony numer telefonu "
                        "albo potwierdzony adres e-mail."
                    ),
                },
                "firma": {
                    "type": "string",
                    "description": (
                        "Nazwa firmy, jeżeli rozmówca ją podał."
                    ),
                },
                "branza": {
                    "type": "string",
                    "description": (
                        "Krótka nazwa branży, jeżeli jest znana."
                    ),
                },
                "opis_procesu": {
                    "type": "string",
                    "description": (
                        "Krótki i rzeczowy opis procesu "
                        "albo problemu do omówienia."
                    ),
                },
                "preferowany_termin": {
                    "type": "string",
                    "description": (
                        "Preferowana pora kontaktu, "
                        "na przykład „jutro po 15”. "
                        "To tylko preferencja, "
                        "a nie zarezerwowany termin."
                    ),
                },
                "zgoda_na_kontakt": {
                    "type": "boolean",
                    "description": (
                        "Musi być true wyłącznie po "
                        "jednoznacznej zgodzie rozmówcy "
                        "na przekazanie danych do Buzzwind."
                    ),
                    "enum": [True],
                },
            },
            "required": [
                "imie",
                "kontakt",
                "zgoda_na_kontakt",
            ],
            "additionalProperties": False,
        },
    }
]

# ============================================================
# BEZPIECZNY KONTEKST STRONY
# ============================================================

SEKCJE = {
    "start": "",

    "szopla": (
        "Rozmówca ogląda sekcję o naszej platformie dla hurtowni "
        "budowlanych — sklep internetowy, POS i kiosk samoobsługowy."
    ),

    "cantix": (
        "Rozmówca ogląda sekcję o naszym silniku konfiguracji, wyceny "
        "i dokumentacji technicznej dla producentów."
    ),

    "agent": (
        "Rozmówca ogląda sekcję Agenta Buzzwind. "
        "Jeżeli pasuje to do pytania, nawiąż do obsługi głosem, "
        "poczty, kalendarza, faktur, CRM i zadań."
    ),

    "ms-gates": (
        "Rozmówca ogląda przykład wdrożenia u producenta bram."
    ),

    "magazyn": (
        "Rozmówca ogląda sekcję inteligentnego magazynu. "
        "Wyraźnie zaznacz, że jest to planowany "
        "albo rozwijany moduł. "
        "Nie przedstawiaj go jako gotowego wdrożenia."
    ),
}


# ============================================================
# MODELE DANYCH
# ============================================================

# Głosy dopuszczane przez modele realtime.
# Wartość spoza listy odpada na walidacji (422), nie dociera do OpenAI.
GLOSY = Literal[
    "alloy",
    "ash",
    "ballad",
    "coral",
    "echo",
    "sage",
    "shimmer",
    "verse",
    "marin",
    "cedar",
]


class SessionContext(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sekcja: Literal[
        "start",
        "szopla",
        "cantix",
        "agent",
        "ms-gates",
        "magazyn",
    ] = "start"

    # Brak pola oznacza głos z REALTIME_VOICE.
    glos: GLOSY | None = None

    # "test" przełącza sesję na prompt testowy i na ręczne sterowanie
    # turami. Działa wyłącznie przy włączonej fladze serwera.
    wariant: Literal["produkcja", "test"] = "produkcja"

    # Pokaz dla konkretnej firmy: slug pliku i klucz z linku.
    demo: str | None = Field(
        default=None,
        pattern=r"^[a-z0-9][a-z0-9-]{1,79}$",
    )

    klucz: str | None = Field(
        default=None,
        min_length=16,
        max_length=64,
    )


class ProsbaOKontakt(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
    )

    imie: str = Field(
        min_length=2,
        max_length=80,
    )

    kontakt: str = Field(
        min_length=5,
        max_length=160,
    )

    firma: str = Field(
        default="",
        max_length=160,
    )

    branza: str = Field(
        default="",
        max_length=120,
    )

    opis_procesu: str = Field(
        default="",
        max_length=1200,
    )

    preferowany_termin: str = Field(
        default="",
        max_length=160,
    )

    zgoda_na_kontakt: bool

    @field_validator("kontakt")
    @classmethod
    def validate_contact(cls, value: str) -> str:
        value = value.strip()

        if "@" in value:
            if not re.fullmatch(
                r"[^@\s]+@[^@\s]+\.[^@\s]+",
                value,
            ):
                raise ValueError(
                    "Nieprawidłowy adres e-mail."
                )

            return value.lower()

        digits = re.sub(r"\D", "", value)

        if not 7 <= len(digits) <= 15:
            raise ValueError(
                "Numer telefonu musi mieć od 7 do 15 cyfr."
            )

        return value

    @field_validator("zgoda_na_kontakt")
    @classmethod
    def validate_consent(cls, value: bool) -> bool:
        if value is not True:
            raise ValueError(
                "Brak zgody na przekazanie danych."
            )

        return value

class WpisTranskryptu(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
    )

    rozmowa_id: str = Field(
        min_length=1,
        max_length=64,
    )

    token: str = Field(
        min_length=64,
        max_length=64,
    )

    nr: int = Field(
        ge=0,
        le=transkrypty.MAX_WPISOW,
    )

    rola: Literal["rozmowca", "agent"]

    tekst: str = Field(
        min_length=1,
        max_length=transkrypty.MAX_TEKST,
    )

    czas_klienta_ms: int | None = None


class KoniecTranskryptu(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
    )

    rozmowa_id: str = Field(
        min_length=1,
        max_length=64,
    )

    token: str = Field(
        min_length=64,
        max_length=64,
    )

    powod: Literal[
        "uzytkownik",
        "polaczenie",
        "blad",
        "strona",
    ]


# ============================================================
# FASTAPI
# ============================================================

app = FastAPI(
    title="Buzzwind Voice Agent API",
    version="2.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=sorted(ALLOWED_ORIGINS),
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
)

app.mount(
    "/widget",
    StaticFiles(directory="static/widget"),
    name="widget",
)


# ============================================================
# PROSTE LIMITY W PAMIĘCI
#
# To jest dodatkowe zabezpieczenie aplikacji.
# Produkcyjny limit powinien być również ustawiony
# na Nginx, Cloudflare albo innym reverse proxy.
# ============================================================

_rate_buckets: dict[str, deque[float]] = defaultdict(deque)

_recent_leads: dict[str, float] = {}


def get_client_ip(request: Request) -> str:
    """
    Reverse proxy powinien usuwać nagłówki przesłane
    przez użytkownika i ustawiać własne.
    """

    for header in (
        "cf-connecting-ip",
        "x-real-ip",
        "x-forwarded-for",
    ):
        value = request.headers.get(header)

        if value:
            return value.split(",")[0].strip()

    if request.client:
        return request.client.host

    return "unknown"


def check_origin(request: Request) -> None:
    """
    Żądanie bez nagłówka Origin traktujemy tak samo
    jak żądanie z obcego źródła.

    Endpoint /health celowo nie korzysta z tej funkcji,
    żeby monitoring działał bez nagłówka Origin.
    """

    origin = request.headers.get("origin")

    if origin not in ALLOWED_ORIGINS:
        raise HTTPException(
            status_code=403,
            detail="Niedozwolone źródło żądania.",
        )


def enforce_rate_limit(
    request: Request,
    bucket: str,
    limit: int,
    window_seconds: int,
) -> None:
    now = time.monotonic()

    key = f"{bucket}:{get_client_ip(request)}"

    queue = _rate_buckets[key]

    while queue and now - queue[0] > window_seconds:
        queue.popleft()

    if len(queue) >= limit:
        raise HTTPException(
            status_code=429,
            detail=(
                "Zbyt wiele żądań. "
                "Spróbuj ponownie później."
            ),
        )

    queue.append(now)


def safety_identifier(request: Request) -> str:
    raw = get_client_ip(request).encode("utf-8")

    secret = SAFETY_ID_SECRET.encode("utf-8")

    return hmac.new(
        secret,
        raw,
        hashlib.sha256,
    ).hexdigest()


def wariant_testowy(
    context: SessionContext | None,
) -> bool:
    """
    Wariant testowy wymaga trzech rzeczy naraz: pola w żądaniu,
    flagi serwera i obecności pliku z promptem testowym. Brak
    którejkolwiek daje sesję produkcyjną.
    """
    return bool(
        context
        and context.wariant == "test"
        and PROMPT_TEST_ENABLED
        and INSTRUKCJE_TEST is not None
    )


def wczytaj_demo(
    context: SessionContext | None,
) -> dict | None:
    """
    Zwraca dane pokazu albo None, gdy sesja nie jest pokazem.
    Zły klucz, brak pliku albo wygaśnięcie kończą się błędem HTTP,
    żeby link nie otwierał po cichu zwykłego Buzza.
    """
    if not context or not context.demo:
        return None

    sciezka = DEMA_DIR / f"{context.demo}.json"

    try:
        dane = json.loads(sciezka.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise HTTPException(
            status_code=404,
            detail="Nie znaleziono pokazu.",
        )

    if not context.klucz or not hmac.compare_digest(
        str(dane.get("klucz", "")),
        context.klucz,
    ):
        raise HTTPException(
            status_code=403,
            detail="Nieprawidłowy link do pokazu.",
        )

    wygasa = dane.get("wygasa")

    if wygasa and datetime.fromisoformat(wygasa) < datetime.now(timezone.utc):
        raise HTTPException(
            status_code=410,
            detail="Pokaz wygasł.",
        )

    return dane


def build_instructions(
    context: SessionContext | None,
    demo: dict | None = None,
) -> str:
    if demo:
        return (
            INSTRUKCJE_DEMO
            .replace("{NAZWA}", str(demo.get("nazwa", "")))
            .replace("{BAZA_WIEDZY}", str(demo.get("baza_wiedzy", "")))
        )

    baza = (
        INSTRUKCJE_TEST
        if wariant_testowy(context)
        else INSTRUKCJE
    )

    if not context:
        return baza

    section_note = SEKCJE.get(
        context.sekcja,
        "",
    )

    if not section_note:
        return baza

    return (
        f"{baza}\n\n"
        f"# KONTEKST STRONY\n"
        f"{section_note}"
    )


def turn_detection(
    context: SessionContext | None,
) -> dict:
    """
    Produkcja zostaje przy domyślnych create_response i
    interrupt_response, czyli serwer sam zamyka tury i przerywa
    odpowiedź. Wariant testowy oddaje obie decyzje widgetowi,
    żeby samo potaknięcie rozmówcy nie wywoływało odpowiedzi.
    """
    # Pokaz: semantyczna detekcja końca wypowiedzi z niską gotowością.
    # Model czeka, aż rozmówca skończy myśl, zamiast wchodzić w słowo
    # po 0,7 s ciszy. Produkcja zostaje bez zmian.
    if context and context.demo:
        return {
            "type": "semantic_vad",
            "eagerness": "low",
        }

    detekcja = {
        "type": "server_vad",
        "threshold": 0.5,
        "prefix_padding_ms": 300,
        "silence_duration_ms": 700,
    }

    if wariant_testowy(context):
        detekcja["create_response"] = False
        detekcja["interrupt_response"] = False

    return detekcja


def wybierz_glos(
    context: SessionContext | None,
) -> str:
    """
    Głos podany w żądaniu ma pierwszeństwo przed REALTIME_VOICE.
    Lista dopuszczalnych wartości jest wymuszona przez GLOSY.
    """

    if context and context.glos:
        return context.glos

    return REALTIME_VOICE


def lead_fingerprint(
    data: ProsbaOKontakt,
) -> str:
    normalized = "|".join(
        [
            data.kontakt.lower().strip(),
            data.imie.lower().strip(),
            data.opis_procesu.lower().strip(),
        ]
    )

    return hashlib.sha256(
        normalized.encode("utf-8")
    ).hexdigest()


def build_make_contact_payload(
    data: ProsbaOKontakt,
    request: Request,
) -> dict[str, str]:
    """Mapuje dane narzędzia na kontrakt formularza buzzwind.ai."""

    if "@" in data.kontakt:
        email = data.kontakt
        phone = ""
    else:
        email = ""
        phone = data.kontakt

    page_url = request.headers.get("referer", "").strip()

    if not page_url:
        origin = request.headers.get("origin", "").strip()
        page_url = f"{origin.rstrip('/')}/" if origin else ""

    return {
        "name": data.imie,
        "email": email,
        "phone": phone,
        "company": data.firma or "",
        "service": "kontakt",
        "message": data.opis_procesu,
        "source": "buzzwind",
        "form_type": "contact_form",
        "page_url": page_url,
        "utm": "",
        "submitted_at": datetime.now(
            timezone.utc
        ).isoformat(
            timespec="milliseconds"
        ).replace(
            "+00:00",
            "Z",
        ),
    }


# ============================================================
# HEALTH
# ============================================================

@app.get("/health")
async def health() -> dict:
    return {
        "ok": True,
        "service": "buzzwind-voice-agent",
        "model": REALTIME_MODEL,
    }

# ============================================================
# TWORZENIE KRÓTKOTRWAŁEGO KLUCZA REALTIME
# ============================================================

@app.post("/api/session")
async def create_session(
    request: Request,
    kontekst: SessionContext | None = None,
) -> dict:
    check_origin(request)

    enforce_rate_limit(
        request=request,
        bucket="session",
        limit=SESSION_LIMIT_PER_MINUTE,
        window_seconds=60,
    )

    demo = wczytaj_demo(kontekst)

    slowa_kluczowe = (
        [str(demo.get("nazwa", ""))] + DEMO_SLOWA_KLUCZOWE
        if demo
        else SLOWA_KLUCZOWE
    )

    audio_config = {
        "input": {
            "noise_reduction": {
                "type": NOISE_REDUCTION,
            },

            "transcription": {
                "model": TRANSCRIBE_MODEL,
                "keywords": slowa_kluczowe,
            },

            "turn_detection": turn_detection(kontekst),
        },
    }

    if OPENAI_OUTPUT_MODE == "audio":
        audio_config["output"] = {
            "voice": wybierz_glos(kontekst),
        }

    payload = {
        "session": {
            "type": "realtime",
            "model": REALTIME_MODEL,
            "output_modalities": [OPENAI_OUTPUT_MODE],
            "instructions": build_instructions(kontekst, demo),
            "audio": audio_config,

            "max_output_tokens": MAX_OUTPUT_TOKENS,

            "tools": NARZEDZIA,
            "tool_choice": "auto",
        }
    }

    # W pokazie agent nie zapisuje zgłoszeń — nic nie trafia do Make.
    if demo:
        payload["session"].pop("tools", None)
        payload["session"].pop("tool_choice", None)

    headers = {
        "Authorization": (
            f"Bearer {OPENAI_API_KEY}"
        ),
        "Content-Type": "application/json",
        "OpenAI-Safety-Identifier": (
            safety_identifier(request)
        ),
    }

    try:
        async with httpx.AsyncClient(
            timeout=20
        ) as client:
            response = await client.post(
                (
                    "https://api.openai.com/"
                    "v1/realtime/client_secrets"
                ),
                headers=headers,
                json=payload,
            )

            response.raise_for_status()

            dane = response.json()

    except httpx.TimeoutException as exc:
        log.warning(
            "OpenAI client secret timeout: %s",
            exc,
        )

        raise HTTPException(
            status_code=504,
            detail=(
                "Przekroczono czas tworzenia "
                "sesji głosowej."
            ),
        ) from exc

    except httpx.HTTPStatusError as exc:
        body = exc.response.text[:1000]

        log.error(
            (
                "OpenAI client secret error "
                "status=%s body=%s"
            ),
            exc.response.status_code,
            body,
        )

        raise HTTPException(
            status_code=502,
            detail=(
                "Nie udało się utworzyć "
                "sesji głosowej."
            ),
        ) from exc

    except (
        httpx.RequestError,
        ValueError,
    ) as exc:
        log.exception(
            "OpenAI client secret unexpected error"
        )

        raise HTTPException(
            status_code=502,
            detail=(
                "Błąd połączenia "
                "z usługą głosową."
            ),
        ) from exc

    # Transkrypt jest dodatkiem: cokolwiek się tu wywali, sesja głosowa
    # musi powstać. Dlatego osobny try, poza obsługą błędów OpenAI.
    if transkrypty.WLACZONE:
        try:
            rozmowa = await run_in_threadpool(
                transkrypty.nowa_rozmowa,
                (
                    f"demo:{kontekst.demo}"
                    if demo
                    else (kontekst.sekcja if kontekst else "start")
                ),
                safety_identifier(request),
                (dane.get("session") or {}).get("id"),
            )

            if rozmowa:
                rozmowa_id, token = rozmowa

                dane["buzzwind"] = {
                    "rozmowa_id": rozmowa_id,
                    "token": token,
                }
        except Exception:
            log.exception(
                "Nie udało się utworzyć rozmowy transkryptu"
            )

    return dane


# ============================================================
# JEDNORAZOWY TOKEN ELEVENLABS TTS WEBSOCKET
# ============================================================

@app.post("/api/tts/token")
async def create_tts_token(
    request: Request,
    response: Response,
) -> dict:
    check_origin(request)

    enforce_rate_limit(
        request=request,
        bucket="tts-token",
        limit=TTS_TOKEN_LIMIT_PER_MINUTE,
        window_seconds=60,
    )

    if OPENAI_OUTPUT_MODE != "text":
        raise HTTPException(
            status_code=409,
            detail="Zewnętrzny TTS nie jest aktywny.",
        )

    if not ELEVENLABS_API_KEY or not ELEVENLABS_VOICE_ID:
        log.error("ElevenLabs TTS token configuration unavailable")

        raise HTTPException(
            status_code=503,
            detail="Usługa syntezy mowy nie jest skonfigurowana.",
        )

    headers = {
        "xi-api-key": ELEVENLABS_API_KEY,
        "Accept": "application/json",
    }

    try:
        async with httpx.AsyncClient(timeout=10) as client:
            upstream_response = await client.post(
                ELEVENLABS_TTS_TOKEN_URL,
                headers=headers,
            )

            upstream_response.raise_for_status()

    except httpx.TimeoutException as exc:
        log.warning("ElevenLabs TTS token endpoint timeout")

        raise HTTPException(
            status_code=504,
            detail="Przekroczono czas tworzenia tokenu syntezy mowy.",
        ) from exc

    except httpx.HTTPStatusError as exc:
        log.error(
            "ElevenLabs TTS token endpoint error status=%s",
            exc.response.status_code,
        )

        raise HTTPException(
            status_code=502,
            detail="Nie udało się utworzyć tokenu syntezy mowy.",
        ) from exc

    except httpx.RequestError as exc:
        log.error("ElevenLabs TTS token endpoint connection error")

        raise HTTPException(
            status_code=502,
            detail="Nie udało się połączyć z usługą syntezy mowy.",
        ) from exc

    try:
        upstream_data = upstream_response.json()
    except ValueError as exc:
        log.error("ElevenLabs TTS token endpoint returned invalid JSON")

        raise HTTPException(
            status_code=502,
            detail="Usługa syntezy mowy zwróciła nieprawidłową odpowiedź.",
        ) from exc

    token = (
        upstream_data.get("token")
        if isinstance(upstream_data, dict)
        else None
    )

    if not isinstance(token, str) or not token.strip():
        log.error("ElevenLabs TTS token endpoint returned no token")

        raise HTTPException(
            status_code=502,
            detail="Usługa syntezy mowy zwróciła nieprawidłową odpowiedź.",
        )

    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"

    log.info("ElevenLabs TTS single-use token created")

    return {
        "token": token.strip(),
        "voice_id": ELEVENLABS_VOICE_ID,
        "model_id": ELEVENLABS_MODEL_ID,
        "language_code": ELEVENLABS_LANGUAGE_CODE,
        "output_format": ELEVENLABS_OUTPUT_FORMAT,
        "expires_in_seconds": 900,
    }


# ============================================================
# PRZEKAZANIE PROŚBY O KONTAKT
# ============================================================

@app.post(
    "/api/tool/zapisz-prosbe-o-kontakt"
)
async def zapisz_prosbe_o_kontakt(
    data: ProsbaOKontakt,
    request: Request,
) -> dict:
    check_origin(request)

    enforce_rate_limit(
        request=request,
        bucket="lead",
        limit=LEAD_LIMIT_PER_HOUR,
        window_seconds=3600,
    )

    if not MAKE_WEBHOOK:
        log.error(
            "MAKE_WEBHOOK is not configured"
        )

        raise HTTPException(
            status_code=503,
            detail=(
                "Odbiorca zgłoszeń "
                "nie jest skonfigurowany."
            ),
        )

    now = time.monotonic()

    fingerprint = lead_fingerprint(data)

    # Usuwamy stare odciski zgłoszeń.
    expired = [
        key
        for key, created in _recent_leads.items()
        if now - created > 600
    ]

    for key in expired:
        _recent_leads.pop(
            key,
            None,
        )

    # Ochrona przed dwukrotnym wywołaniem
    # tego samego narzędzia przez agenta.
    if fingerprint in _recent_leads:
        return {
            "ok": True,
            "status": "juz_przekazano",
            "message": (
                "Ta sama prośba o kontakt "
                "została już wcześniej przekazana."
            ),
        }

    request_id = str(uuid4())

    payload = build_make_contact_payload(
        data,
        request,
    )

    try:
        async with httpx.AsyncClient(
            timeout=15
        ) as client:
            response = await client.post(
                MAKE_WEBHOOK,
                json=payload,
            )

            response.raise_for_status()

    except httpx.TimeoutException as exc:
        log.warning(
            "Lead webhook timeout request_id=%s",
            request_id,
        )

        raise HTTPException(
            status_code=504,
            detail=(
                "Nie udało się teraz "
                "przekazać zgłoszenia."
            ),
        ) from exc

    except httpx.HTTPStatusError as exc:
        log.error(
            (
                "Lead webhook error "
                "request_id=%s status=%s body=%s"
            ),
            request_id,
            exc.response.status_code,
            exc.response.text[:500],
        )

        raise HTTPException(
            status_code=502,
            detail=(
                "Odbiorca zgłoszenia "
                "zwrócił błąd."
            ),
        ) from exc

    except httpx.RequestError as exc:
        log.exception(
            (
                "Lead webhook connection error "
                "request_id=%s"
            ),
            request_id,
        )

        raise HTTPException(
            status_code=502,
            detail=(
                "Nie udało się połączyć "
                "z odbiorcą zgłoszenia."
            ),
        ) from exc

    _recent_leads[fingerprint] = now

    return {
        "ok": True,
        "status": "przekazano",
        "request_id": request_id,
        "message": (
            "Prośba o kontakt została przekazana. "
            "Preferowany termin nie jest "
            "rezerwacją spotkania."
        ),
    }


# ============================================================
# TRANSKRYPT ROZMOWY
#
# Treść wpisu nie trafia do logów — ani tutaj, ani w module zapisu.
# ============================================================

def _sprawdz_wstep_transkryptu(request: Request) -> None:
    """Wspólne kontrole obu endpointów transkryptu."""

    check_origin(request)

    enforce_rate_limit(
        request=request,
        bucket="transkrypt",
        limit=TRANSKRYPT_LIMIT_PER_MINUTE,
        window_seconds=60,
    )

    if not transkrypty.WLACZONE:
        raise HTTPException(
            status_code=404,
            detail="Zapis transkryptów nie jest aktywny.",
        )


async def _wymagaj_tokenu(
    rozmowa_id: str,
    token: str,
) -> None:
    poprawny = await run_in_threadpool(
        transkrypty.sprawdz_token,
        rozmowa_id,
        token,
    )

    if not poprawny:
        raise HTTPException(
            status_code=403,
            detail="Nieprawidłowa sesja transkryptu.",
        )


@app.post("/api/transkrypt/wpis")
async def transkrypt_wpis(
    dane: WpisTranskryptu,
    request: Request,
):
    _sprawdz_wstep_transkryptu(request)

    try:
        await _wymagaj_tokenu(
            dane.rozmowa_id,
            dane.token,
        )

        wynik = await run_in_threadpool(
            transkrypty.zapisz_wpis,
            dane.rozmowa_id,
            dane.nr,
            dane.rola,
            dane.tekst,
            dane.czas_klienta_ms,
        )

    except HTTPException:
        raise

    except Exception:
        log.exception(
            "Błąd zapisu wpisu transkryptu rozmowa_id=%s nr=%s",
            dane.rozmowa_id,
            dane.nr,
        )

        raise HTTPException(
            status_code=500,
            detail="Błąd zapisu transkryptu.",
        )

    if wynik == "limit":
        return JSONResponse(
            status_code=409,
            content={"status": "limit"},
        )

    return {"status": wynik}


@app.post("/api/transkrypt/koniec")
async def transkrypt_koniec(
    dane: KoniecTranskryptu,
    request: Request,
) -> dict:
    _sprawdz_wstep_transkryptu(request)

    try:
        await _wymagaj_tokenu(
            dane.rozmowa_id,
            dane.token,
        )

        await run_in_threadpool(
            transkrypty.zakoncz,
            dane.rozmowa_id,
            dane.powod,
        )

    except HTTPException:
        raise

    except Exception:
        log.exception(
            "Błąd zamknięcia transkryptu rozmowa_id=%s",
            dane.rozmowa_id,
        )

        raise HTTPException(
            status_code=500,
            detail="Błąd zapisu transkryptu.",
        )

    return {"status": "zakonczono"}
