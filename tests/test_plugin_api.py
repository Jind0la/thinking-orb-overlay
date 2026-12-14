"""Tests für die thinking-orb Status-Bridge (plugin_api.py).

Lauf:  uv run --with "pytest httpx fastapi" pytest tests/ -q
Hinweis: Der Modul-Import startet den Loopback-Thread (Import-Side-Effect,
bewusst). Im Testkontext ist der Port 8799 evtl. vom echten Backend belegt —
der Thread scheitert dann still (Bind-Fehler-Log). Die Route-Tests setzen
_bound gezielt; eine Autouse-Fixture isoliert _state/_clients/_bound zwischen
den Tests (Definitionsreihenfolge-unabhängig).
"""
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

os.environ["THINKING_ORB_DISABLE_LOOPBACK"] = "1"  # kein Bind auf 8799 im Test

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "plugin" / "dashboard"))
import plugin_api  # noqa: E402

_app = FastAPI()
_app.include_router(plugin_api.router)
client = TestClient(_app)


@pytest.fixture(autouse=True)
def isolated_backend_state():
    """Jeder Test startet mit bekanntem Zustand — keine Reihenfolge-Lotterie."""
    with plugin_api._lock:
        plugin_api._state = {"state": "breathing", "mood": "calm", "mood_set_at": 0.0, "attention": 0}
        plugin_api._clients.clear()
        plugin_api._bound = True
    yield
    with plugin_api._lock:
        plugin_api._state = {"state": "breathing", "mood": "calm", "mood_set_at": 0.0, "attention": 0}
        plugin_api._clients.clear()
        plugin_api._bound = True


def test_report_valid_state():
    r = client.post("/report", json={"state": "working", "seq": 1})
    assert r.status_code == 200
    assert r.json() == {"ok": True}
    with plugin_api._lock:
        assert plugin_api._state["state"] == "working"
        assert plugin_api._clients[plugin_api._CLIENT_LEGACY]["seq"] == 1


def test_report_invalid_state_rejected():
    r = client.post("/report", json={"state": "dancing", "seq": 2})
    assert r.status_code == 400
    assert r.json() == {"ok": False}
    with plugin_api._lock:
        assert plugin_api._state["state"] == "breathing"  # unverändert


def test_report_invalid_json_rejected():
    r = client.post("/report", data="kein json", headers={"Content-Type": "application/json"})
    assert r.status_code == 400
    assert r.json() == {"ok": False}


def test_report_stale_seq_is_hard_503():
    """Out-of-Order innerhalb EINES Clients: ältere seq → hart 503 (Vertrag
    AGENTS.md), State bleibt."""
    assert client.post("/report", json={"state": "breathing", "seq": 10, "cid": "win-a"}).status_code == 200
    r = client.post("/report", json={"state": "working", "seq": 5, "cid": "win-a"})
    assert r.status_code == 503
    assert r.json() == {"ok": False, "error": "stale"}
    with plugin_api._lock:
        assert plugin_api._state["state"] == "breathing"
        assert plugin_api._clients["win-a"]["state"] == "breathing"


def test_legacy_report_without_cid_never_rejects():
    """Altchip-Pfad kennt keinen seq-Guard (gemeinsame Identität, Review 3)."""
    assert client.post("/report", json={"state": "connecting"}).status_code == 200
    assert client.post("/report", json={"state": "working", "seq": 1}).status_code == 200
    r = client.post("/report", json={"state": "breathing"})
    assert r.status_code == 200
    assert r.json() == {"ok": True}


def test_two_clients_do_not_lock_each_other_out():
    """Zwei Fenster (je eigene cid, je eigener seq-Zähler): keins wird ausgesperrt.

    Live gebissen 2026-12-14: 5.380× 503 "stale", weil ein fensterlokaler seq
    gegen einen globalen geprüft wurde — das zweite Fenster war faktisch tot.
    """
    assert client.post("/report", json={"state": "working", "seq": 900_000_001, "cid": "win-a"}).status_code == 200
    assert client.post("/report", json={"state": "working", "seq": 500, "cid": "win-b"}).status_code == 200
    with plugin_api._lock:
        assert plugin_api._clients["win-a"]["seq"] == 900_000_001
        assert plugin_api._clients["win-b"]["seq"] == 500


def test_same_client_out_of_order_is_still_hard_503():
    """Vertrag: innerhalb EINES Clients bleibt Out-of-Order hart 503 (Review B2)."""
    assert client.post("/report", json={"state": "working", "seq": 11, "cid": "win-a"}).status_code == 200
    r = client.post("/report", json={"state": "breathing", "seq": 10, "cid": "win-a"})
    assert r.status_code == 503
    assert r.json() == {"ok": False, "error": "stale"}
    with plugin_api._lock:
        assert plugin_api._state["state"] == "working"
        assert plugin_api._clients["win-a"]["state"] == "working"


def test_client_without_seq_is_accepted_without_ordering():
    """Ohne seq gibt es keinen Ordnungswert — akzeptiert, weil der Merge zweier
    Clients rangbasiert ist (nicht ankunftsabhängig). Nur INNERHALB eines
    Clients braucht es seq für den Guard."""
    r = client.post("/report", json={"state": "working", "cid": "win-a"})
    assert r.status_code == 200
    with plugin_api._lock:
        assert plugin_api._clients["win-a"]["seq"] == 0
        assert plugin_api._state["state"] == "working"


def test_merge_active_beats_idle_in_any_order():
    """Fenster A arbeitet, B ist leer → der Orb zeigt Arbeit, egal wer zuletzt
    meldet (Review B1)."""
    assert client.post("/report", json={"state": "working", "seq": 1, "cid": "win-a"}).status_code == 200
    assert client.post("/report", json={"state": "breathing", "seq": 1, "cid": "win-b"}).status_code == 200
    with plugin_api._lock:
        assert plugin_api._state["state"] == "working"
    # B meldet erneut leer, A schweigt → bleibt working
    assert client.post("/report", json={"state": "breathing", "seq": 2, "cid": "win-b"}).status_code == 200
    with plugin_api._lock:
        assert plugin_api._state["state"] == "working"


def test_merge_specific_activity_wins_over_generic_busy():
    """Grok-Review: innerhalb der Aktiv-Stufe darf nicht der jüngste Heartbeat
    gewinnen. composing (Antwort wird geschrieben) schlägt ein generisches
    working des anderen Fensters — in BEIDEN Reihenfolgen, sonst flattert der
    Orb im 5s-Takt."""
    assert client.post("/report", json={"state": "composing", "seq": 1, "cid": "win-a"}).status_code == 200
    assert client.post("/report", json={"state": "working", "seq": 1, "cid": "win-b"}).status_code == 200
    with plugin_api._lock:
        assert plugin_api._state["state"] == "composing"
    # B's nächster Heartbeat darf es nicht kippen
    assert client.post("/report", json={"state": "working", "seq": 2, "cid": "win-b"}).status_code == 200
    with plugin_api._lock:
        assert plugin_api._state["state"] == "composing"
    # Gegenrichtung: A meldet generisch, B spezifisch → B gewinnt
    assert client.post("/report", json={"state": "working", "seq": 3, "cid": "win-a"}).status_code == 200
    assert client.post("/report", json={"state": "searching", "seq": 3, "cid": "win-b"}).status_code == 200
    with plugin_api._lock:
        assert plugin_api._state["state"] == "searching"


def test_merge_working_beats_connecting():
    """Review 3: ein Fenster mit abgerissenem Gateway darf echte Arbeit eines
    anderen Fensters nicht überdecken."""
    assert client.post("/report", json={"state": "connecting", "seq": 1, "cid": "win-a"}).status_code == 200
    assert client.post("/report", json={"state": "working", "seq": 1, "cid": "win-b"}).status_code == 200
    with plugin_api._lock:
        assert plugin_api._state["state"] == "working"


def test_merge_working_beats_listening():
    """Bewusste Entscheidung: echte Arbeit schlägt 'wartet auf Eingabe'."""
    assert client.post("/report", json={"state": "listening", "seq": 1, "cid": "win-a"}).status_code == 200
    assert client.post("/report", json={"state": "working", "seq": 1, "cid": "win-b"}).status_code == 200
    with plugin_api._lock:
        assert plugin_api._state["state"] == "working"


def test_merge_connecting_beats_listening():
    """Kaputte Gateway-Verbindung ist die wichtigere Wahrheit als 'ich höre zu'."""
    assert client.post("/report", json={"state": "listening", "seq": 1, "cid": "win-a"}).status_code == 200
    assert client.post("/report", json={"state": "connecting", "seq": 1, "cid": "win-b"}).status_code == 200
    with plugin_api._lock:
        assert plugin_api._state["state"] == "connecting"


def test_attention_is_not_lost_when_another_client_wins_the_merge():
    """Review 3: attention darf nicht am Merge-Gewinner hängen — sonst
    verschluckt ein Fenster mit 'besserem' State die fertige Antwort."""
    assert client.post("/report", json={"state": "composing", "seq": 1, "cid": "win-a"}).status_code == 200
    base = int(time.time() * 1000)
    # Verlierer im Merge (working) meldet die fertige Antwort → muss zählen
    assert client.post("/report", json={"state": "working", "seq": 1, "cid": "win-b",
                                        "attention": base}).status_code == 200
    with plugin_api._lock:
        assert plugin_api._state["attention"] == base
        assert plugin_api._state["state"] == "composing"


def test_attention_dedupes_the_same_answer_from_two_windows():
    """Dieselbe fertige Antwort aus zwei Fenstern (ms-Abstand) pulst EINMAL."""
    base = int(time.time() * 1000)
    assert client.post("/report", json={"state": "composing", "seq": 1, "cid": "win-a",
                                        "attention": base}).status_code == 200
    # zweites Fenster, 40 ms später, gleiche Antwort → kein zweiter Puls
    assert client.post("/report", json={"state": "composing", "seq": 1, "cid": "win-b",
                                        "attention": base + 40}).status_code == 200
    with plugin_api._lock:
        assert plugin_api._state["attention"] == base
    # echte nächste Antwort (deutlich später) → neuer Puls
    assert client.post("/report", json={"state": "composing", "seq": 3, "cid": "win-a",
                                        "attention": base + 60_000}).status_code == 200
    with plugin_api._lock:
        assert plugin_api._state["attention"] == base + 60_000


def test_dead_client_state_expires_after_ttl():
    """Ein Fenster, das die TTL schweigt, darf den Orb nicht festhalten."""
    assert client.post("/report", json={"state": "working", "seq": 1, "cid": "win-a"}).status_code == 200
    assert client.post("/report", json={"state": "breathing", "seq": 1, "cid": "win-b"}).status_code == 200
    with plugin_api._lock:
        assert plugin_api._state["state"] == "working"          # A arbeitet
        plugin_api._clients["win-a"]["seen"] -= plugin_api._CLIENT_TTL_S + 1  # A verstummt
    server, base = _mood_server()
    try:
        with urllib.request.urlopen(f"{base}/status", timeout=3) as resp:
            body = json.loads(resp.read())
        assert body["state"] == "breathing"                      # A ist raus, B gewinnt
    finally:
        server.shutdown()
        server.server_close()
    with plugin_api._lock:
        assert "win-a" not in plugin_api._clients                # wirklich aussortiert


def test_merge_without_any_client_is_breathing():
    """/status ohne lebende Clients bleibt neutral."""
    server, base = _mood_server()
    try:
        with urllib.request.urlopen(f"{base}/status", timeout=3) as resp:
            assert json.loads(resp.read())["state"] == "breathing"
    finally:
        server.shutdown()
        server.server_close()


def test_legacy_chip_cannot_overwrite_a_live_client():
    """Review-Minor: der Altchip läuft als eigener Client und überschreibt den
    zusammengeführten State nicht direkt."""
    assert client.post("/report", json={"state": "composing", "seq": 1, "cid": "win-a"}).status_code == 200
    assert client.post("/report", json={"state": "breathing", "seq": 1}).status_code == 200  # Altchip
    with plugin_api._lock:
        assert plugin_api._clients[plugin_api._CLIENT_LEGACY]["state"] == "breathing"
        assert plugin_api._state["state"] == "composing"   # Merge, keine Überschreibung


def test_legacy_chip_is_not_seq_guarded():
    """Review 3: mehrere Altchips TEILEN die Identität — ein Guard dort wäre
    genau der Lockout-Bug. Altchips werden ohne Ordering gemergt."""
    assert client.post("/report", json={"state": "working", "seq": 5000}).status_code == 200
    r = client.post("/report", json={"state": "breathing", "seq": 10})
    assert r.status_code == 200
    with plugin_api._lock:
        assert plugin_api._clients[plugin_api._CLIENT_LEGACY]["seq"] == 10
        assert plugin_api._state["state"] == "breathing"


def test_seqless_legacy_report_is_always_accepted():
    """Ohne seq kein Ordnungswert — Altchip meldet trotzdem, ohne 503-Kaskade."""
    assert client.post("/report", json={"state": "connecting"}).status_code == 200
    assert client.post("/report", json={"state": "working", "seq": 3}).status_code == 200
    r = client.post("/report", json={"state": "breathing"})
    assert r.status_code == 200
    with plugin_api._lock:
        assert plugin_api._state["state"] == "breathing"


def test_bool_seq_is_not_a_counter():
    """bool ist int-Subclass — True zählt nie als Zähler, sondern als "keine seq"."""
    r = client.post("/report", json={"state": "working", "seq": True, "cid": "win-a"})
    assert r.status_code == 200
    with plugin_api._lock:
        assert plugin_api._clients["win-a"]["seq"] == 0


def test_report_503_when_not_bound():
    """Bind-Fail muss HART 503 sein — kein stilles Lügen."""
    plugin_api._bound = False
    r = client.post("/report", json={"state": "working", "seq": 99})
    assert r.status_code == 503
    assert r.json() == {"ok": False, "error": "loopback not bound"}


def test_loopback_get_path_restriction():
    """GET-Pfadprüfung gegen einen echten ephemeren Server (Port 0):
    /status → 200, alles andere → 404, Query-String leakt keinen Status."""
    server = ThreadingHTTPServer(("127.0.0.1", 0), plugin_api._Handler)
    port = server.server_address[1]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    try:
        base = f"http://127.0.0.1:{port}"
        with urllib.request.urlopen(f"{base}/status", timeout=3) as resp:
            assert resp.status == 200
            import json
            assert json.loads(resp.read())["state"] == plugin_api._state["state"]
        # andere Pfade → 404
        for path in ("/whatever", "/status/", "/status?x=1"):
            try:
                urllib.request.urlopen(f"{base}{path}", timeout=3)
                raise AssertionError(f"{path} hätte 404 geben müssen")
            except urllib.error.HTTPError as e:
                assert e.code == 404, f"{path} → {e.code}"
    finally:
        server.shutdown()
        server.server_close()


# --- Mood-Dimension (2026-08-19) ---


def _mood_server():
    """Ephemerer Loopback-Server mit dem echten _Handler (POST /mood)."""
    server = ThreadingHTTPServer(("127.0.0.1", 0), plugin_api._Handler)
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


def _post(base, path, payload):
    req = urllib.request.Request(
        f"{base}{path}", data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=3) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as e:
        # send_error liefert HTML-Body — nur JSON parsen, wenn es eines ist
        try:
            return e.code, json.loads(e.read())
        except Exception:
            return e.code, {}


def test_mood_set_and_status_includes_mood():
    server, base = _mood_server()
    try:
        # Status enthält mood (Default calm)
        with urllib.request.urlopen(f"{base}/status", timeout=3) as resp:
            assert json.loads(resp.read()) == {"state": "breathing", "mood": "calm", "attention": 0}
        code, body = _post(base, "/mood", {"mood": "shy"})
        assert code == 200 and body == {"ok": True}
        with urllib.request.urlopen(f"{base}/status", timeout=3) as resp:
            assert json.loads(resp.read()) == {"state": "breathing", "mood": "shy", "attention": 0}
    finally:
        server.shutdown()
        server.server_close()


def test_mood_unknown_rejected():
    server, base = _mood_server()
    try:
        code, body = _post(base, "/mood", {"mood": "dancing"})
        assert code == 400 and body == {"ok": False}
        with plugin_api._lock:
            assert plugin_api._state["mood"] == "calm"  # unverändert
    finally:
        server.shutdown()
        server.server_close()


def test_mood_bad_payload_rejected():
    server, base = _mood_server()
    try:
        req = urllib.request.Request(f"{base}/mood", data=b"kein json",
                                     method="POST")
        try:
            urllib.request.urlopen(req, timeout=3)
            raise AssertionError("hätte 400 geben müssen")
        except urllib.error.HTTPError as e:
            assert e.code == 400
    finally:
        server.shutdown()
        server.server_close()


def test_state_report_leaves_mood_untouched():
    """/report (Chip) fasst mood nie an — nur /mood ändert die Stimmung."""
    server, base = _mood_server()
    try:
        _post(base, "/mood", {"mood": "aroused"})
        r = client.post("/report", json={"state": "working", "seq": 1})
        assert r.status_code == 200
        with plugin_api._lock:
            assert plugin_api._state["mood"] == "aroused"
            assert plugin_api._state["state"] == "working"
    finally:
        server.shutdown()
        server.server_close()


def test_mood_wrong_path_404():
    """POST nur auf exakt /mood — /status und Fremdpfade bleiben dicht."""
    server, base = _mood_server()
    try:
        for path in ("/status", "/mood/", "/mood?x=1", "/whatever"):
            code, _ = _post(base, path, {"mood": "shy"})
            assert code == 404, f"{path} → {code}"
        with plugin_api._lock:
            assert plugin_api._state["mood"] == "calm"
    finally:
        server.shutdown()
        server.server_close()


# --- Mood-Abklingen (Timeout, 2026-08-19) ---


def test_mood_decays_after_timeout():
    """Timeout abgelaufen → /status liefert calm (Orb fällt von selbst zurück)."""
    server, base = _mood_server()
    try:
        import time as _t
        with plugin_api._lock:
            plugin_api._state["mood"] = "shy"
            plugin_api._state["mood_set_at"] = _t.time() - plugin_api._MOOD_TIMEOUTS["shy"] - 10
        with urllib.request.urlopen(f"{base}/status", timeout=3) as resp:
            assert json.loads(resp.read()) == {"state": "breathing", "mood": "calm", "attention": 0}
    finally:
        server.shutdown()
        server.server_close()


def test_mood_keeps_within_timeout():
    """Innerhalb des Timeouts bleibt der Mood stehen."""
    server, base = _mood_server()
    try:
        import time as _t
        with plugin_api._lock:
            plugin_api._state["mood"] = "joyful"
            plugin_api._state["mood_set_at"] = _t.time() - 60  # 12min-Timeout, 1min alt
        with urllib.request.urlopen(f"{base}/status", timeout=3) as resp:
            assert json.loads(resp.read()) == {"state": "breathing", "mood": "joyful", "attention": 0}
    finally:
        server.shutdown()
        server.server_close()


def test_mood_repost_refreshes_timer():
    """Erneutes Setzen frischt den Timer auf — Emotion hält, solange genährt."""
    server, base = _mood_server()
    try:
        import time as _t
        with plugin_api._lock:
            plugin_api._state["mood"] = "aroused"
            plugin_api._state["mood_set_at"] = _t.time() - plugin_api._MOOD_TIMEOUTS["aroused"] + 5
        # Fast abgelaufen — ein neuer POST resetet
        code, _ = _post(base, "/mood", {"mood": "aroused"})
        assert code == 200
        with urllib.request.urlopen(f"{base}/status", timeout=3) as resp:
            assert json.loads(resp.read()) == {"state": "breathing", "mood": "aroused", "attention": 0}
    finally:
        server.shutdown()
        server.server_close()


def test_calm_has_no_timeout():
    """calm ist der Grundzustand — kein Timeout, bleibt stabil."""
    server, base = _mood_server()
    try:
        import time as _t
        with plugin_api._lock:
            plugin_api._state["mood"] = "calm"
            plugin_api._state["mood_set_at"] = _t.time() - 99999
        with urllib.request.urlopen(f"{base}/status", timeout=3) as resp:
            assert json.loads(resp.read()) == {"state": "breathing", "mood": "calm", "attention": 0}
    finally:
        server.shutdown()
        server.server_close()


# --- Attention-Signal (Antwort final geschrieben, 2026-08-19) ---


def test_report_with_attention_reaches_status():
    """attention aus /report landet im /status — die App pulst nur bei Änderung."""
    r = client.post("/report", json={"state": "breathing", "seq": 1, "attention": 1234567890123})
    assert r.status_code == 200
    with plugin_api._lock:
        assert plugin_api._state["attention"] == 1234567890123
    server, base = _mood_server()
    try:
        with urllib.request.urlopen(f"{base}/status", timeout=3) as resp:
            assert json.loads(resp.read())["attention"] == 1234567890123
    finally:
        server.shutdown()
        server.server_close()


def test_report_without_attention_keeps_last():
    """Heartbeat-/State-Reports ohne attention lassen den letzten Wert bestehen."""
    client.post("/report", json={"state": "working", "seq": 1, "attention": 42})
    r = client.post("/report", json={"state": "breathing", "seq": 2})
    assert r.status_code == 200
    with plugin_api._lock:
        assert plugin_api._state["attention"] == 42


def test_report_nonpositive_attention_ignored():
    """0/negatives attention ist kein Signal — wird nie übernommen."""
    client.post("/report", json={"state": "working", "seq": 1, "attention": 0})
    with plugin_api._lock:
        assert plugin_api._state["attention"] == 0
    client.post("/report", json={"state": "breathing", "seq": 2, "attention": -5})
    with plugin_api._lock:
        assert plugin_api._state["attention"] == 0


def test_report_bool_attention_ignored():
    """bool ist kein attention-Signal (Review-Minor #5) — True ist
    int-Subclass und würde sonst als 1 durchrutschen."""
    client.post("/report", json={"state": "breathing", "seq": 1, "attention": True})
    with plugin_api._lock:
        assert plugin_api._state["attention"] == 0


def test_stale_report_does_not_touch_attention():
    """Out-of-Order-Report (503) darf attention nicht überschreiben."""
    client.post("/report", json={"state": "breathing", "seq": 10, "cid": "win-a", "attention": 99})
    r = client.post("/report", json={"state": "working", "seq": 5, "cid": "win-a", "attention": 777})
    assert r.status_code == 503
    with plugin_api._lock:
        assert plugin_api._state["attention"] == 99


# --- App-Toggle: Orb an/aus aus dem Chip (2026-08-20) ---
# Die Start-/Stop-Helfer (_orb_running/_orb_start/_orb_stop) sind gemockt —
# echte pgrep/pkill würden den laufenden Orb des Users killen bzw. wirklich
# starten. Die Routen-Semantik (supported, Idempotenz, Fehlerpfade) wird
# gegen die Mocks getestet; die Helfer selbst sind 1-Zeiler auf pgrep/pkill.


def _fake_running(value):
    return lambda: value


class _FakeBin:
    def __init__(self, exists):
        self._exists = exists

    def is_file(self):
        return self._exists


def test_app_status_on_darwin(monkeypatch):
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(plugin_api, "_orb_running", _fake_running(True))
    r = client.get("/app/status")
    assert r.status_code == 200
    assert r.json() == {"supported": True, "running": True, "platform": "darwin"}


def test_app_status_off_darwin_unsupported(monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")
    r = client.get("/app/status")
    assert r.status_code == 200
    assert r.json() == {"supported": False, "running": False, "platform": "linux"}


def test_app_start_when_running_is_idempotent(monkeypatch):
    """Läuft der Orb schon, darf /app/start keinen zweiten Prozess spawnen."""
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(plugin_api, "_orb_running", _fake_running(True))
    started = []
    monkeypatch.setattr(plugin_api, "_orb_start", lambda: started.append(True))
    r = client.post("/app/start")
    assert r.status_code == 200
    assert r.json() == {"ok": True, "running": True}
    assert started == []


def test_app_start_launches_binary(monkeypatch):
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(plugin_api, "_orb_running", _fake_running(False))
    monkeypatch.setattr(plugin_api, "_ORB_BIN", _FakeBin(True))
    started = []
    monkeypatch.setattr(plugin_api, "_orb_start", lambda: started.append(True))
    r = client.post("/app/start")
    assert r.status_code == 200
    assert r.json() == {"ok": True, "running": False}
    assert started == [True]


def test_app_start_missing_binary_500(monkeypatch):
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(plugin_api, "_orb_running", _fake_running(False))
    monkeypatch.setattr(plugin_api, "_ORB_BIN", _FakeBin(False))
    started = []
    monkeypatch.setattr(plugin_api, "_orb_start", lambda: started.append(True))
    r = client.post("/app/start")
    assert r.status_code == 500
    assert started == []  # ohne Binary wird nie gestartet


def test_app_stop_only_when_running(monkeypatch):
    monkeypatch.setattr(sys, "platform", "darwin")
    stopped = []
    monkeypatch.setattr(plugin_api, "_orb_stop", lambda: stopped.append(True))
    # läuft → kill
    monkeypatch.setattr(plugin_api, "_orb_running", _fake_running(True))
    r = client.post("/app/stop")
    assert r.status_code == 200
    assert r.json() == {"ok": True, "running": True}
    assert stopped == [True]
    # läuft nicht mehr → idempotent, kein zweiter kill
    monkeypatch.setattr(plugin_api, "_orb_running", _fake_running(False))
    r = client.post("/app/stop")
    assert r.status_code == 200
    assert r.json() == {"ok": True, "running": False}
    assert stopped == [True]


def test_app_start_off_darwin_501(monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")
    r = client.post("/app/start")
    assert r.status_code == 501
    r = client.post("/app/stop")
    assert r.status_code == 501