"""
Zapis transkryptów rozmów z Buzzem.

Moduł jest celowo synchroniczny — endpointy w main.py wołają go przez
starlette.concurrency.run_in_threadpool, żeby sqlite nie blokował pętli
zdarzeń.

Treść wpisów nie trafia do logów. Logujemy wyłącznie identyfikatory
i liczby.
"""

import argparse
import hashlib
import hmac
import json
import logging
import os
import re
import sqlite3
import sys
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from uuid import uuid4


# ============================================================
# KONFIGURACJA
# ============================================================
# Czytana przy imporcie, jak w main.py. Stałe modułowe są odczytywane
# wewnątrz funkcji, więc testy mogą je podmieniać przez patch.object.

def _czytaj_wlaczone() -> bool:
    wartosc = os.getenv("TRANSKRYPTY_WLACZONE", "1").strip().lower()

    return wartosc not in ("0", "false", "nie")


WLACZONE = _czytaj_wlaczone()

DB_PATH = os.getenv(
    "TRANSKRYPTY_DB",
    "/data/transkrypty.db",
)

RETENCJA_DNI = int(
    os.getenv("TRANSKRYPTY_RETENCJA_DNI", "90")
)

# Token transkryptu żyje tyle, ile najdłuższa sensowna rozmowa.
TOKEN_WAZNOSC_S = 3 * 3600

MAX_TEKST = 4000

MAX_WPISOW = 500


log = logging.getLogger("buzzwind-agent-web")


# Sekret do podpisywania tokenów rozmowy. Ustawiany z main.py, żeby
# moduł nie czytał drugi raz tej samej zmiennej środowiskowej.
_SEKRET: bytes = b""


def ustaw_sekret(sekret: bytes) -> None:
    global _SEKRET

    _SEKRET = sekret


def _sekret() -> bytes:
    if not _SEKRET:
        raise RuntimeError(
            "Sekret transkryptów nie został ustawiony."
        )

    return _SEKRET


# ============================================================
# CZAS
# ============================================================
# Wszystkie znaczniki w UTC, ISO 8601 z "Z". Jednolity format pozwala
# porównywać je w SQL jako tekst.

def _teraz() -> str:
    return _z_datetime(
        datetime.now(timezone.utc)
    )


def _z_datetime(moment: datetime) -> str:
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)

    return moment.astimezone(
        timezone.utc
    ).isoformat(
        timespec="milliseconds"
    ).replace(
        "+00:00",
        "Z",
    )


def _na_datetime(wartosc: str) -> datetime:
    return datetime.fromisoformat(
        wartosc.replace("Z", "+00:00")
    )


# ============================================================
# POŁĄCZENIE I SCHEMAT
# ============================================================

_SCHEMAT = (
    """
    CREATE TABLE IF NOT EXISTS rozmowy (
        id TEXT PRIMARY KEY,
        utworzono TEXT NOT NULL,
        zakonczono TEXT,
        powod_konca TEXT,
        sekcja TEXT,
        ip_hmac TEXT,
        openai_session_id TEXT
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS wpisy (
        id INTEGER PRIMARY KEY,
        rozmowa_id TEXT NOT NULL
            REFERENCES rozmowy(id) ON DELETE CASCADE,
        nr INTEGER NOT NULL,
        rola TEXT NOT NULL
            CHECK(rola IN ('rozmowca', 'agent')),
        tekst TEXT NOT NULL,
        czas_serwera TEXT NOT NULL,
        czas_klienta_ms INTEGER,
        UNIQUE(rozmowa_id, nr, rola)
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_rozmowy_utworzono
        ON rozmowy(utworzono)
    """,
)


@contextmanager
def _baza():
    """
    Nowe połączenie na każde wywołanie, zawsze zamykane.

    Sam `with sqlite3.connect(...)` domyka transakcję, ale nie zamyka
    połączenia — przy połączeniu na wywołanie byłby to wyciek, dlatego
    zamknięcie jest tutaj, w finally.

    Schemat zakładamy leniwie, przy każdym połączeniu — CREATE ...
    IF NOT EXISTS jest tanie, a dzięki temu nie ma żadnego hooka
    startowego (TestClient bez context managera by go nie odpalił)
    ani stanu, który rozjechałby się po podmianie DB_PATH w testach.
    """

    katalog = os.path.dirname(DB_PATH)

    if katalog:
        os.makedirs(katalog, exist_ok=True)

    connection = sqlite3.connect(DB_PATH, timeout=5)

    try:
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA foreign_keys=ON")

        for polecenie in _SCHEMAT:
            connection.execute(polecenie)

        yield connection

        connection.commit()
    except Exception:
        connection.rollback()

        raise
    finally:
        connection.close()


# ============================================================
# TOKEN ROZMOWY
# ============================================================

def token_dla(rozmowa_id: str) -> str:
    return hmac.new(
        _sekret(),
        rozmowa_id.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


def sprawdz_token(rozmowa_id: str, token: str) -> bool:
    """
    Każdy powód odrzucenia daje ten sam wynik — nie podpowiadamy,
    czy rozmowa nie istnieje, czy token jest zły, czy wygasł.
    """

    oczekiwany = token_dla(rozmowa_id)

    if not hmac.compare_digest(oczekiwany, token):
        return False

    with _baza() as connection:
        wiersz = connection.execute(
            "SELECT utworzono FROM rozmowy WHERE id = ?",
            (rozmowa_id,),
        ).fetchone()

    if wiersz is None:
        return False

    wiek = (
        datetime.now(timezone.utc)
        - _na_datetime(wiersz["utworzono"])
    ).total_seconds()

    return wiek <= TOKEN_WAZNOSC_S


# ============================================================
# ZAPIS
# ============================================================

def nowa_rozmowa(
    sekcja: str | None,
    ip_hmac: str | None,
    openai_session_id: str | None,
) -> tuple[str, str] | None:
    if not WLACZONE:
        return None

    usun_stare()

    rozmowa_id = str(uuid4())

    with _baza() as connection:
        connection.execute(
            """
            INSERT INTO rozmowy (
                id, utworzono, sekcja, ip_hmac, openai_session_id
            )
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                rozmowa_id,
                _teraz(),
                sekcja,
                ip_hmac,
                openai_session_id,
            ),
        )

    log.info(
        "transkrypt: nowa rozmowa %s",
        rozmowa_id,
    )

    return rozmowa_id, token_dla(rozmowa_id)


def zapisz_wpis(
    rozmowa_id: str,
    nr: int,
    rola: str,
    tekst: str,
    czas_klienta_ms: int | None = None,
) -> str:
    if not WLACZONE:
        return "wylaczone"

    with _baza() as connection:
        ile = connection.execute(
            "SELECT COUNT(*) FROM wpisy WHERE rozmowa_id = ?",
            (rozmowa_id,),
        ).fetchone()[0]

        if ile >= MAX_WPISOW:
            return "limit"

        cursor = connection.execute(
            """
            INSERT OR IGNORE INTO wpisy (
                rozmowa_id, nr, rola, tekst,
                czas_serwera, czas_klienta_ms
            )
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                rozmowa_id,
                nr,
                rola,
                tekst,
                _teraz(),
                czas_klienta_ms,
            ),
        )

        if cursor.rowcount == 0:
            return "duplikat"

    return "zapisano"


def zakoncz(rozmowa_id: str, powod: str) -> None:
    """
    Idempotentne: pierwszy koniec wygrywa, kolejne nic nie zmieniają.
    """

    if not WLACZONE:
        return None

    with _baza() as connection:
        connection.execute(
            """
            UPDATE rozmowy
            SET zakonczono = ?, powod_konca = ?
            WHERE id = ? AND zakonczono IS NULL
            """,
            (
                _teraz(),
                powod,
                rozmowa_id,
            ),
        )

    return None


def usun_stare() -> int:
    granica = _z_datetime(
        datetime.now(timezone.utc)
        - timedelta(days=RETENCJA_DNI)
    )

    with _baza() as connection:
        cursor = connection.execute(
            "DELETE FROM rozmowy WHERE utworzono < ?",
            (granica,),
        )

        usuniete = cursor.rowcount

    if usuniete > 0:
        log.info(
            "transkrypt: usunięto %s starych rozmów",
            usuniete,
        )

    return usuniete


# ============================================================
# ODCZYT
# ============================================================

def lista_rozmow(
    od: datetime,
    do: datetime | None = None,
) -> list[dict]:
    warunki = ["utworzono >= ?"]
    parametry: list[str] = [_z_datetime(od)]

    if do is not None:
        warunki.append("utworzono <= ?")
        parametry.append(_z_datetime(do))

    with _baza() as connection:
        wiersze = connection.execute(
            f"""
            SELECT
                r.id,
                r.utworzono,
                r.zakonczono,
                r.powod_konca,
                r.sekcja,
                (
                    SELECT COUNT(*)
                    FROM wpisy w
                    WHERE w.rozmowa_id = r.id
                ) AS liczba_wpisow
            FROM rozmowy r
            WHERE {' AND '.join(warunki)}
            ORDER BY r.utworzono
            """,
            parametry,
        ).fetchall()

    return [
        {
            "id": wiersz["id"],
            "utworzono": wiersz["utworzono"],
            "zakonczono": wiersz["zakonczono"],
            "powod_konca": wiersz["powod_konca"],
            "sekcja": wiersz["sekcja"],
            "liczba_wpisow": wiersz["liczba_wpisow"],
            "czas_trwania_s": _czas_trwania(
                wiersz["utworzono"],
                wiersz["zakonczono"],
            ),
        }
        for wiersz in wiersze
    ]


def _czas_trwania(
    utworzono: str,
    zakonczono: str | None,
) -> float | None:
    if not zakonczono:
        return None

    return (
        _na_datetime(zakonczono)
        - _na_datetime(utworzono)
    ).total_seconds()


def rozmowa(rozmowa_id: str) -> dict | None:
    with _baza() as connection:
        meta = connection.execute(
            """
            SELECT
                id, utworzono, zakonczono, powod_konca,
                sekcja, ip_hmac, openai_session_id
            FROM rozmowy
            WHERE id = ?
            """,
            (rozmowa_id,),
        ).fetchone()

        if meta is None:
            return None

        wpisy = connection.execute(
            """
            SELECT nr, rola, tekst, czas_serwera, czas_klienta_ms
            FROM wpisy
            WHERE rozmowa_id = ?
            ORDER BY
                nr,
                CASE rola WHEN 'rozmowca' THEN 0 ELSE 1 END
            """,
            (rozmowa_id,),
        ).fetchall()

    return {
        "id": meta["id"],
        "utworzono": meta["utworzono"],
        "zakonczono": meta["zakonczono"],
        "powod_konca": meta["powod_konca"],
        "sekcja": meta["sekcja"],
        "ip_hmac": meta["ip_hmac"],
        "openai_session_id": meta["openai_session_id"],
        "czas_trwania_s": _czas_trwania(
            meta["utworzono"],
            meta["zakonczono"],
        ),
        "wpisy": [dict(wiersz) for wiersz in wpisy],
    }


# ============================================================
# CLI — CZYTANIE ROZMÓW
# ============================================================
# Na serwerze:
#   sudo docker exec agent-web python -m app.transkrypty [opcje]
#
# Narzędzie jest wyłącznie do odczytu: nie zapisuje, nie kasuje
# i celowo nie woła usun_stare(). Wyłącznik TRANSKRYPTY_WLACZONE
# dotyczy zapisu, więc czytamy niezależnie od jego wartości.
#
# Funkcje pomocnicze są modułowe, nie wewnątrz uruchom_cli() —
# testy wołają je bez uruchamiania podprocesu.

_OKRES = re.compile(r"^(\d+)([mhd])$")

_JEDNOSTKI = {
    "m": "minutes",
    "h": "hours",
    "d": "days",
}

_ETYKIETY = {
    "rozmowca": "rozmówca:",
    "agent": "Buzz:    ",
}

BRAK_ZAKONCZENIA = "w toku / brak zakończenia"


def parsuj_okres(
    tekst: str,
    teraz: datetime | None = None,
) -> datetime:
    """
    "30m", "24h", "7d", "90d" — wstecz od teraz.
    "2026-10-27" — północ UTC tego dnia.
    Cokolwiek innego — ValueError z komunikatem po polsku.
    """

    wartosc = (tekst or "").strip()

    dopasowanie = _OKRES.match(wartosc)

    if dopasowanie:
        if teraz is None:
            teraz = datetime.now(timezone.utc)

        jednostka = _JEDNOSTKI[dopasowanie.group(2)]

        return teraz - timedelta(
            **{jednostka: int(dopasowanie.group(1))}
        )

    try:
        dzien = datetime.strptime(wartosc, "%Y-%m-%d")
    except ValueError:
        raise ValueError(
            f"Niepoprawny okres: {tekst!r}. "
            "Użyj 30m, 24h, 7d albo daty w formacie 2026-10-27."
        ) from None

    return dzien.replace(tzinfo=timezone.utc)


def formatuj_czas_trwania(sekundy: float | None) -> str:
    if sekundy is None:
        return BRAK_ZAKONCZENIA

    calkowite = int(sekundy)

    if calkowite < 60:
        return f"{calkowite} s"

    return f"{calkowite // 60} min {calkowite % 60} s"


def _odmien(
    liczba: int,
    jedna: str,
    kilka: str,
    wiele: str,
) -> str:
    """
    Polska odmiana po liczbie: 1 rozmowa, 2 rozmowy, 5 rozmów,
    12 rozmów, 22 rozmowy.
    """

    if liczba == 1:
        forma = jedna
    elif liczba % 10 in (2, 3, 4) and liczba % 100 not in (12, 13, 14):
        forma = kilka
    else:
        forma = wiele

    return f"{liczba} {forma}"


def _liczba_wpisow(pozycja: dict) -> int:
    ile = pozycja.get("liczba_wpisow")

    if ile is None:
        return len(pozycja.get("wpisy") or ())

    return ile


def _naglowek(pozycja: dict) -> list[str]:
    moment = _na_datetime(
        pozycja["utworzono"]
    ).strftime("%Y-%m-%d %H:%M UTC")

    opis = " · ".join(
        (
            f"── {moment}",
            f"sekcja: {pozycja['sekcja'] or 'brak'}",
            formatuj_czas_trwania(pozycja["czas_trwania_s"]),
            _odmien(
                _liczba_wpisow(pozycja),
                "wypowiedź",
                "wypowiedzi",
                "wypowiedzi",
            ),
            f"koniec: {pozycja['powod_konca'] or 'brak'}",
        )
    )

    # Pełne id w osobnej linii — do skopiowania do --rozmowa.
    return [opis, f"   id: {pozycja['id']}"]


def formatuj_dla_czlowieka(rozmowy: list[dict]) -> str:
    """
    Rozmowy w kolejności, w jakiej przyszły. Teksty wypowiedzi nie są
    obcinane — to jedyny sposób dojścia do pełnej treści.
    """

    if not rozmowy:
        return "Brak rozmów w podanym okresie."

    linie: list[str] = []
    razem_wpisow = 0
    bez_zakonczenia = 0

    for pozycja in rozmowy:
        razem_wpisow += _liczba_wpisow(pozycja)

        if not pozycja["zakonczono"]:
            bez_zakonczenia += 1

        if linie:
            linie.append("")

        linie.extend(_naglowek(pozycja))

        for wpis in pozycja.get("wpisy") or ():
            etykieta = _ETYKIETY.get(
                wpis["rola"],
                wpis["rola"] + ":",
            )

            linie.append("   " + etykieta + " " + wpis["tekst"])

    linie.append("")
    linie.append("──")
    linie.append(
        " · ".join(
            (
                "Razem: "
                + _odmien(
                    len(rozmowy),
                    "rozmowa",
                    "rozmowy",
                    "rozmów",
                ),
                _odmien(
                    razem_wpisow,
                    "wypowiedź",
                    "wypowiedzi",
                    "wypowiedzi",
                ),
                f"bez zakończenia: {bez_zakonczenia}",
            )
        )
    )

    return "\n".join(linie)


def formatuj_jsonl(rozmowy: list[dict]) -> str:
    """Jedna rozmowa — jedna linia JSON: metadane plus lista wpisów."""

    return "\n".join(
        json.dumps(pozycja, ensure_ascii=False, sort_keys=True)
        for pozycja in rozmowy
    )


def zbierz_rozmowy(
    od: datetime | None = None,
    do: datetime | None = None,
    rozmowa_id: str | None = None,
    pelne: bool = True,
) -> list[dict]:
    """
    Zawsze od najnowszej. Przy podanym rozmowa_id zakres jest
    ignorowany, zgodnie z opisem opcji --rozmowa.
    """

    if rozmowa_id:
        jedna = rozmowa(rozmowa_id)

        if jedna is None:
            return []

        jedna["liczba_wpisow"] = len(jedna["wpisy"])

        return [jedna]

    naglowki = sorted(
        lista_rozmow(od, do),
        key=lambda pozycja: pozycja["utworzono"],
        reverse=True,
    )

    if not pelne:
        return naglowki

    pelna: list[dict] = []

    for pozycja in naglowki:
        szczegoly = rozmowa(pozycja["id"])

        # None tylko przy wyścigu z retencją — wtedy pomijamy.
        if szczegoly is None:
            continue

        szczegoly["liczba_wpisow"] = len(szczegoly["wpisy"])

        pelna.append(szczegoly)

    return pelna


def uruchom_cli(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m app.transkrypty",
        description=(
            "Czyta zapisane rozmowy z Buzzem. Tylko odczyt — "
            "nic nie zmienia i nie usuwa."
        ),
    )
    parser.add_argument(
        "--od",
        default="7d",
        metavar="OKRES",
        help=(
            "Początek zakresu: 30m, 24h, 7d, 90d wstecz od teraz "
            "albo data 2026-10-27 (północ UTC). Domyślnie 7d."
        ),
    )
    parser.add_argument(
        "--do",
        default=None,
        metavar="OKRES",
        help="Koniec zakresu, ta sama składnia. Domyślnie teraz.",
    )
    parser.add_argument(
        "--rozmowa",
        default=None,
        metavar="ID",
        help="Jedna rozmowa po id; --od i --do są wtedy pomijane.",
    )
    parser.add_argument(
        "--lista",
        action="store_true",
        help="Tylko nagłówki rozmów, bez treści dialogu.",
    )
    parser.add_argument(
        "--jsonl",
        action="store_true",
        help=(
            "Wypis maszynowy: jedna rozmowa to jedna linia JSON "
            "z metadanymi i wpisami. Zawsze z treścią wpisów."
        ),
    )

    argumenty = parser.parse_args(argv)

    # Wypis jest po polsku, więc wymuszamy UTF-8 także tam, gdzie
    # konsola ma inne kodowanie domyślne.
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

    if not os.path.exists(DB_PATH):
        print("Brak bazy transkryptów: " + DB_PATH)

        return 1

    od = None
    do = None

    if not argumenty.rozmowa:
        try:
            od = parsuj_okres(argumenty.od)

            if argumenty.do:
                do = parsuj_okres(argumenty.do)
        except ValueError as blad:
            print(str(blad))

            return 2

    rozmowy = zbierz_rozmowy(
        od=od,
        do=do,
        rozmowa_id=argumenty.rozmowa,
        pelne=argumenty.jsonl or not argumenty.lista,
    )

    if argumenty.rozmowa and not rozmowy:
        print("Brak rozmowy o id: " + argumenty.rozmowa)

        return 1

    if argumenty.jsonl:
        if rozmowy:
            print(formatuj_jsonl(rozmowy))

        return 0

    print(formatuj_dla_czlowieka(rozmowy))

    return 0


if __name__ == "__main__":
    raise SystemExit(uruchom_cli())
