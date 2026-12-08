"""Tryb pokazowy dla konkretnej firmy: /api/session z polami demo i klucz."""
import json
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_contracts import ContractTestCase, main  # noqa: E402

KLUCZ = "k" * 24


class DemoSessionTests(ContractTestCase):
    def setUp(self):
        super().setUp()
        self._tmp = tempfile.TemporaryDirectory()
        self._stary_dir = main.DEMA_DIR
        main.DEMA_DIR = Path(self._tmp.name)

    def tearDown(self):
        main.DEMA_DIR = self._stary_dir
        self._tmp.cleanup()
        super().tearDown()

    def zapisz(self, slug="martech", wygasa_za_dni=30, klucz=KLUCZ):
        wygasa = datetime.now(timezone.utc) + timedelta(days=wygasa_za_dni)
        (main.DEMA_DIR / f"{slug}.json").write_text(json.dumps({
            "slug": slug,
            "nazwa": "Martech",
            "klucz": klucz,
            "baza_wiedzy": "## Oferta\n- pompy ciepła\n- odwierty",
            "wygasa": wygasa.isoformat(),
        }), encoding="utf-8")

    def wyslana_sesja(self, client_mock):
        return client_mock.post.call_args.kwargs["json"]["session"]

    def test_pokaz_uzywa_bazy_wiedzy_firmy_i_nie_ma_narzedzi(self):
        self.zapisz()
        res, _, _, client_mock = self.post_session({"demo": "martech", "klucz": KLUCZ})
        self.assertEqual(res.status_code, 200, res.text)
        sesja = self.wyslana_sesja(client_mock)
        self.assertIn("w firmie Martech", sesja["instructions"])
        self.assertIn("odwierty", sesja["instructions"])
        self.assertNotIn("{NAZWA}", sesja["instructions"])
        self.assertNotIn("Jesteś Buzz", sesja["instructions"])
        self.assertNotIn("tools", sesja)
        self.assertNotIn("tool_choice", sesja)
        self.assertIn("Martech", sesja["audio"]["input"]["transcription"]["keywords"])

    def test_zwykla_sesja_bez_zmian(self):
        res, _, _, client_mock = self.post_session({})
        self.assertEqual(res.status_code, 200, res.text)
        sesja = self.wyslana_sesja(client_mock)
        self.assertIn("Jesteś Buzz", sesja["instructions"])
        self.assertIn("tools", sesja)
        self.assertNotIn("Martech", sesja["audio"]["input"]["transcription"]["keywords"])

    def test_zly_klucz_403(self):
        self.zapisz()
        res = self.client.post("/api/session", headers={"Origin": "https://buzzwind.ai"},
                               json={"demo": "martech", "klucz": "z" * 24})
        self.assertEqual(res.status_code, 403)

    def test_brak_klucza_403(self):
        self.zapisz()
        res = self.client.post("/api/session", headers={"Origin": "https://buzzwind.ai"},
                               json={"demo": "martech"})
        self.assertEqual(res.status_code, 403)

    def test_brak_pliku_404(self):
        res = self.client.post("/api/session", headers={"Origin": "https://buzzwind.ai"},
                               json={"demo": "nie-ma", "klucz": KLUCZ})
        self.assertEqual(res.status_code, 404)

    def test_wygasly_410(self):
        self.zapisz(wygasa_za_dni=-1)
        res = self.client.post("/api/session", headers={"Origin": "https://buzzwind.ai"},
                               json={"demo": "martech", "klucz": KLUCZ})
        self.assertEqual(res.status_code, 410)

    def test_slug_ze_sciezka_odrzucony(self):
        res = self.client.post("/api/session", headers={"Origin": "https://buzzwind.ai"},
                               json={"demo": "../etc/passwd", "klucz": KLUCZ})
        self.assertEqual(res.status_code, 422)

    def test_strona_pokazowa_z_agent_buzzwind_ai(self):
        self.zapisz()
        res, _, _, _ = self.post_session({"demo": "martech", "klucz": KLUCZ},
                                         origin="https://agent.buzzwind.ai")
        self.assertEqual(res.status_code, 200, res.text)

    def test_pokaz_ma_semantyczna_detekcje_i_slowa_regionu(self):
        self.zapisz()
        res, _, _, client_mock = self.post_session({"demo": "martech", "klucz": KLUCZ})
        self.assertEqual(res.status_code, 200, res.text)
        wejscie = self.wyslana_sesja(client_mock)["audio"]["input"]
        self.assertEqual(wejscie["turn_detection"], {"type": "semantic_vad", "eagerness": "low"})
        self.assertIn("koło Bydgoszczy", wejscie["transcription"]["keywords"])

    def test_produkcja_zostaje_przy_server_vad(self):
        res, _, _, client_mock = self.post_session({})
        wejscie = self.wyslana_sesja(client_mock)["audio"]["input"]
        self.assertEqual(wejscie["turn_detection"]["type"], "server_vad")
        self.assertNotIn("koło Bydgoszczy", wejscie["transcription"]["keywords"])
