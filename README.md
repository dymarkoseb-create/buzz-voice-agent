# Buzz — real-time voice sales agent for websites

Buzz is a voice AI agent that talks to website visitors like a company's best first salesperson: it asks how to address them, listens, finds out what they need and collects contact requests. It runs live on [buzzwind.ai](https://buzzwind.ai).

## Highlights

- **Real-time voice:** WebRTC straight from the browser to the OpenAI Realtime API, with optional ElevenLabs speech synthesis.
- **Secure by design:** API keys never reach the browser; the backend issues only short-lived ephemeral tokens. Audio never passes through the server.
- **Tool calling:** the agent saves contact requests through a backend tool and forwards them to a Make webhook.
- **Transcripts:** text-only conversation logs in SQLite with signed tokens, rate limits and automatic 90-day retention.
- **Per-company demo mode:** the same agent can be set up with a specific company's knowledge, so an owner hears how it would talk to their customers.
- **Production setup:** Python backend in Docker behind Caddy, a one-command deploy script with health checks, and contract tests.

Agent behaviour is defined in `app/instrukcje.md` (in Polish, as the agent serves the Polish market).

Designed and built by Sebastian Dymarkowski, working AI-native with Claude as a coding partner.

---

*Technical documentation below is in Polish.*

# Buzzwind — agent głosowy na stronie

Backend agenta głosowego dla `buzzwind.ai`, oparty na OpenAI Realtime API.
Działa na VPS pod `https://agent.buzzwind.ai`, za reverse proxy Caddy.

## Architektura

```
przeglądarka (buzzwind.ai)
   │  1. POST /api/session  → efemeryczny klucz + token transkryptu
   │  2. WebRTC bezpośrednio do OpenAI Realtime
   │  3. POST /api/tts/token → jednorazowy token ElevenLabs
   │     (WebSocket do ElevenLabs też bezpośrednio z przeglądarki)
   │  4. wywołanie funkcji → POST /api/tool/zapisz-prosbe-o-kontakt
   │  5. wypowiedzi tekstem → POST /api/transkrypt/wpis, /koniec
   ▼
agent.buzzwind.ai  (Caddy → kontener agent-web:8080)
   │
   ├─→ OpenAI Realtime API  ·  ElevenLabs  ·  Make webhook
   └─→ /data/transkrypty.db  (wolumen agent-web-data)
```

Klucze API nigdy nie trafiają do przeglądarki — zarówno OpenAI, jak
i ElevenLabs dostają od niej wyłącznie krótkożyciowe tokeny wydane przez
backend. Instrukcje agenta, granice i obsługa zgłoszeń zostają po stronie
serwera.

Strumień audio i WebSocket syntezy idą z przeglądarki wprost do dostawców,
więc backend nigdy nie widzi dźwięku — do bazy trafia tylko tekst, który
widget sam odsyła.

## Endpointy

| Metoda | Ścieżka | Opis |
|---|---|---|
| GET | `/health` | status usługi |
| POST | `/api/session` | tworzy efemeryczny klucz Realtime oraz rozmowę transkryptu (`buzzwind.rozmowa_id` i `buzzwind.token`) |
| POST | `/api/tts/token` | jednorazowy token WebSocket do ElevenLabs |
| POST | `/api/tool/zapisz-prosbe-o-kontakt` | przekazuje zgłoszenie do Make |
| POST | `/api/transkrypt/wpis` | zapisuje jedną wypowiedź; wymaga `rozmowa_id` i `token` z `/api/session` |
| POST | `/api/transkrypt/koniec` | zamyka rozmowę z powodem zakończenia; wymaga tego samego tokenu |

`/api/session` przyjmuje `{"sekcja": "start|szopla|cantix|agent|ms-gates|magazyn"}`
— sekcja doklejana jest do instrukcji jako kontekst strony.

Oba endpointy transkryptu zwracają `404`, gdy zapis jest wyłączony
(`TRANSKRYPTY_WLACZONE=0`), i `403` przy złym lub wygasłym tokenie.

## Zabezpieczenia

- weryfikacja nagłówka `Origin` na wszystkich endpointach `/api/*` — przechodzą
  wyłącznie `https://buzzwind.ai` i `https://www.buzzwind.ai`; żądanie bez
  nagłówka `Origin` również dostaje `403`
- `/health` jest celowo wyłączony ze sprawdzania `Origin`, żeby monitoring
  mógł go odpytywać bez nagłówka
- limity per adres IP, każdy w osobnym kubełku:
  - `SESSION_LIMIT_PER_MINUTE=8` — tworzenie sesji
  - `TTS_TOKEN_LIMIT_PER_MINUTE=8` — tokeny ElevenLabs (stała w kodzie,
    bez zmiennej środowiskowej)
  - `TRANSKRYPT_LIMIT_PER_MINUTE=120` — zapis wypowiedzi (limit wysoki,
    bo jedna rozmowa to kilkadziesiąt żądań)
  - `LEAD_LIMIT_PER_HOUR=6` — zgłoszenia kontaktowe
- anonimizacja IP przez HMAC do `OpenAI-Safety-Identifier`
- token rozmowy transkryptu podpisany HMAC-em, ważny 3 godziny — bez niego
  nie da się dopisać nic do cudzej rozmowy
- ochrona przed dwukrotnym wysłaniem tego samego zgłoszenia
- zgoda na kontakt jako pole wymagane, walidowane
- treść wypowiedzi nigdy nie trafia do logów — logujemy wyłącznie
  identyfikatory i liczby

## Transkrypty rozmów

Zapisywany jest **wyłącznie tekst** wypowiedzi: transkrypcja rozmówcy
z OpenAI i tekst odpowiedzi agenta. Nagranie audio nie powstaje i nie
przechodzi przez backend.

- baza: SQLite w `/data/transkrypty.db`, czyli w nazwanym wolumenie
  `agent-web-data` — przeżywa `docker compose up -d --build`
- dwie tabele: `rozmowy` (metadane) i `wpisy` (wypowiedzi, kasowane
  kaskadą razem z rozmową)
- retencja: `TRANSKRYPTY_RETENCJA_DNI=90`; czyszczenie starszych rozmów
  dzieje się przy **każdym** `POST /api/session`, bez osobnego crona
- wyłączenie: `TRANSKRYPTY_WLACZONE=0` — wtedy `/api/session` nie wydaje
  bloku `buzzwind`, a endpointy transkryptu zwracają `404`
- rozmówca jest o zapisie informowany w panelu widgetu, przed startem
  rozmowy, z odnośnikiem do polityki prywatności na `buzzwind.ai`

### Czytanie rozmów

```bash
sudo docker exec agent-web python -m app.transkrypty --od 7d
```

Narzędzie jest tylko do odczytu — nie zapisuje, nie kasuje i nie rusza
retencji. Opcje:

| Opcja | Znaczenie |
|---|---|
| `--od OKRES` | początek zakresu: `30m`, `24h`, `7d`, `90d` wstecz albo data `2026-10-27` (północ UTC). Domyślnie `7d` |
| `--do OKRES` | koniec zakresu, ta sama składnia. Domyślnie teraz |
| `--rozmowa ID` | jedna rozmowa po id; `--od` i `--do` są pomijane |
| `--lista` | tylko nagłówki, bez treści dialogu |
| `--jsonl` | jedna rozmowa na linię JSON, do dalszej obróbki |

Przykładowy wypis:

```
── 2026-10-27 16:02 UTC · sekcja: szopla · w toku / brak zakończenia · 2 wypowiedzi · koniec: brak
   id: 1afb1bd3-ac25-4ddb-8c73-f6f7d7da9cfa
   rozmówca: Macie coś dla hurtowni?
   Buzz:     Tak, konfigurator i wycena palet po stronie POS.

── 2026-10-27 14:47 UTC · sekcja: agent · 3 min 12 s · 4 wypowiedzi · koniec: uzytkownik
   id: 70ff9d0f-b2b4-43b8-b1e9-f3b005bf911c
   rozmówca: Dzień dobry, czym się zajmujecie?
   Buzz:     Dzień dobry, tu Buzzwind. Budujemy agentów AI dla firm.
   rozmówca: Ile to kosztuje?
   Buzz:     Wycena zależy od zakresu — opowiem, jak to wygląda.

──
Razem: 2 rozmowy · 6 wypowiedzi · bez zakończenia: 1
```

Kody wyjścia: `0` powodzenie (także gdy nic nie znaleziono), `1` brak pliku
bazy albo nieznane id, `2` błędny format `--od` lub `--do`.

## Konfiguracja

Pełna lista zmiennych z komentarzami jest w `.env.example`. Najważniejsze:

| Zmienna | Rola |
|---|---|
| `OPENAI_API_KEY` | klucz z dostępem do Realtime API |
| `MAKE_WEBHOOK` | webhook Make dla zgłoszeń kontaktowych |
| `ELEVENLABS_API_KEY` | klucz do wydawania tokenów syntezy |
| `ELEVENLABS_VOICE_ID` | głos używany przez widget |
| `SAFETY_ID_SECRET` | sekret HMAC — anonimizacja IP do `OpenAI-Safety-Identifier` oraz podpis tokenów transkryptu. Gdy pusty lub nieustawiony, kod bierze `OPENAI_API_KEY`; na produkcji ustaw osobną wartość (`openssl rand -hex 32`) |
| `TRANSKRYPTY_WLACZONE` | `1` włącza zapis transkryptów, `0`/`false`/`nie` wyłącza |
| `TRANSKRYPTY_DB` | ścieżka pliku SQLite, domyślnie `/data/transkrypty.db` |
| `TRANSKRYPTY_RETENCJA_DNI` | po ilu dniach rozmowa jest usuwana, domyślnie `90` |

Podmiana `SAFETY_ID_SECRET` unieważnia tokeny trwających rozmów — nowe
sesje działają normalnie, a wpisy ze starych tokenów dostaną `403`.

## Uruchomienie lokalne

```bash
cp .env.example .env      # uzupełnij klucze
docker compose up --build
curl localhost:8080/health
```

Uwaga: `compose.yml` używa zewnętrznej sieci `n8n_default`, która istnieje
tylko na VPS. Lokalnie zakomentuj sekcję `networks` albo dodaj `ports: ["8080:8080"]`.

Baza transkryptów leży w nazwanym wolumenie `agent-web-data` zamontowanym
pod `/data`. Lokalnie tworzy się sam; `docker compose down -v` go usuwa.

## Wdrożenie

```bash
./deploy.sh
```

Skrypt najpierw sprawdza bezobsługowy dostęp SSH (`BatchMode`), potem pakuje
`app`, `static`, `Dockerfile`, `compose.yml`, `requirements.txt` i `README.md`
do archiwum `tar` i przesyła je **strumieniem przez SSH**, bez pliku
pośredniego po żadnej stronie (`.env`, `.git` i `__pycache__` są wykluczone).
Po stronie serwera, przed rozpakowaniem, kasuje `app/` i `static/`, żeby
usunięte pliki nie zostawały na dysku — więc w tych dwóch katalogach nie może
leżeć nic trwałego. Na końcu uruchamia `docker compose up -d --build`
i weryfikuje `/health`, `/widget/agent.js` oraz `POST /api/session`.

Zmienne środowiskowe na serwerze i wolumen z transkryptami pozostają
nietknięte.

## Konfiguracja na serwerze

- katalog: `/opt/agent-web`
- Caddyfile: `/opt/n8n/Caddyfile` — wpis `agent.buzzwind.ai`
- sieć Dockera: `n8n_default` (zewnętrzna)
- wolumen Dockera: `agent-web-data` zamontowany pod `/data` — trzyma bazę
  transkryptów; nie jest kasowany przy wdrożeniu
- `.env` **tylko na serwerze**, nigdy w repozytorium

## Strona buzzwind.ai

W `.htaccess` musi być `Permissions-Policy` z `microphone=(self)`,
inaczej przeglądarka zablokuje mikrofon.

Informacja o zapisywaniu transkryptu jest w panelu widgetu; jej rozwinięcie
należy trzymać w polityce prywatności na `buzzwind.ai`.
