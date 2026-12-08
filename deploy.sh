#!/usr/bin/env bash
# Wdrożenie na VPS bez rsync — pakowanie tar-em i strumień przez SSH.
# Uruchamiaj z katalogu repozytorium.
# Wymaga dostępu SSH po kluczu oraz sudo NOPASSWD dla /usr/bin/docker.
set -euo pipefail

SERWER="${SERWER:-user@your-server}"
ZDALNY="${ZDALNY:-/opt/agent-web}"
ADRES="${ADRES:-https://agent.buzzwind.ai}"

# Co trafia na serwer. Reszta repozytorium zostaje lokalnie.
ZAWARTOSC=(app static Dockerfile compose.yml requirements.txt README.md)


# ============================================================
# ZABEZPIECZENIA WSTĘPNE
# ============================================================

# ZDALNY jest wstawiany do "rm -rf" na serwerze, więc odrzucamy
# wartości puste, względne, katalog główny i ścieżki z "..".
case "$ZDALNY" in
  "" | "/" | *..*)
    echo "BŁĄD: niebezpieczna wartość ZDALNY: '$ZDALNY'" >&2
    exit 1
    ;;
  /*) ;;
  *)
    echo "BŁĄD: ZDALNY musi być ścieżką bezwzględną: '$ZDALNY'" >&2
    exit 1
    ;;
esac

# Pracujemy zawsze w katalogu skryptu, niezależnie skąd go wywołano.
cd "$(dirname "$0")"

for element in "${ZAWARTOSC[@]}"; do
  if [ ! -e "$element" ]; then
    echo "BŁĄD: brak '$element' w katalogu repozytorium." >&2
    echo "Uruchom skrypt z katalogu repozytorium." >&2
    exit 1
  fi
done


# ============================================================
# POMOCNICZE
# ============================================================

# Kod HTTP albo 000, gdy w ogóle nie udało się połączyć.
kod_http() {
  curl -sS -o /dev/null -w '%{http_code}' --max-time 20 "$@" 2>/dev/null \
    || echo "000"
}

logi_kontenera() {
  echo
  echo "→ Ostatnie 40 linii logów kontenera:"
  ssh "$SERWER" "sudo docker logs agent-web --tail 40" 2>&1 \
    || echo "  (nie udało się pobrać logów)"
}


# ============================================================
# 1/4 — DOSTĘP DO SERWERA
# ============================================================
# Sprawdzamy zanim cokolwiek skasujemy. BatchMode gwarantuje,
# że przy braku klucza skrypt padnie, zamiast czekać na hasło.

echo "→ 1/4 Sprawdzam dostęp do $SERWER"

if ! ssh -o BatchMode=yes -o ConnectTimeout=10 "$SERWER" true; then
  echo "BŁĄD: brak bezobsługowego dostępu SSH do $SERWER." >&2
  echo "Sprawdź klucz: ssh -o BatchMode=yes $SERWER true" >&2
  exit 1
fi


# ============================================================
# 2/4 — WYSYŁKA
# ============================================================
# Archiwum idzie strumieniem, bez pliku pośredniego po żadnej stronie.
# Po stronie serwera, w jednym połączeniu i tuż przed rozpakowaniem:
#   - kasujemy app/ i static/, żeby usunięte pliki nie zostały na dysku
#     (odpowiednik rsync --delete, ale ograniczony do dwóch katalogów),
#   - kasujemy stary main.py z korzenia, pozostałość sprzed przeniesienia
#     kodu do app/,
#   - NIE ruszamy .env ani samego katalogu /opt/agent-web.
# Bez sudo, bo NOPASSWD obejmuje wyłącznie /usr/bin/docker.

echo "→ 2/4 Wysyłam pliki na $SERWER:$ZDALNY"

tar czf - \
  --exclude='.git' \
  --exclude='.env' \
  --exclude='__pycache__' \
  --exclude='*.bak*' \
  --exclude='*.pyc' \
  "${ZAWARTOSC[@]}" \
  | ssh "$SERWER" "
      set -eu
      mkdir -p '$ZDALNY'
      rm -rf '$ZDALNY/app' '$ZDALNY/static'
      rm -f '$ZDALNY/main.py'
      tar xzf - -C '$ZDALNY'
    "


# ============================================================
# 3/4 — PRZEBUDOWA KONTENERA
# ============================================================

echo "→ 3/4 Przebudowuję kontener"

ssh "$SERWER" "cd '$ZDALNY' && sudo docker compose up -d --build"


# ============================================================
# 4/4 — WERYFIKACJA
# ============================================================

echo "→ 4/4 Sprawdzam usługę"

sleep 5

# /health bywa gotowy dopiero po chwili od startu kontenera.
zdrowie="000"

for proba in 1 2 3 4 5 6; do
  zdrowie="$(kod_http "$ADRES/health")"

  if [ "$zdrowie" = "200" ]; then
    break
  fi

  echo "   /health jeszcze nie odpowiada (kod $zdrowie), próba $proba/6"
  sleep 5
done

widget="$(kod_http "$ADRES/widget/agent.js")"

sesja="$(kod_http -X POST "$ADRES/api/session" \
  -H 'Origin: https://buzzwind.ai' \
  -H 'Content-Type: application/json' \
  -d '{"sekcja":"start"}')"

echo
echo "   /health            $zdrowie"
echo "   /widget/agent.js   $widget"
echo "   POST /api/session  $sesja"

if [ "$zdrowie" = "200" ]; then
  echo
  echo "   treść /health:"
  curl -sS --max-time 20 "$ADRES/health" || true
  echo
fi

if [ "$zdrowie" != "200" ] || [ "$widget" != "200" ] || [ "$sesja" != "200" ]; then
  echo
  echo "BŁĄD: wdrożenie nie przeszło weryfikacji." >&2
  logi_kontenera
  exit 1
fi

echo
echo "============================================"
echo " WDROŻENIE ZAKOŃCZONE POMYŚLNIE"
echo " Wszystkie trzy testy zwróciły 200."
echo " $ADRES"
echo "============================================"
