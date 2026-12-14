# 13-thinking-orb-overlay — WAR ROOM

Stand: 2026-08-20 (Chip-Toggle gemergt — Orb an/aus über den Orb-Chip)

## Zweck

Schwebender Agent-Status-Orb (Era) als native macOS-App: rahmenloses,
transparentes Floating-Fenster über dem Desktop; 3D-Partikel-Engine (Port von
thinking-orbs, 9 States); Status live vom Hermes-Plugin-Backend
(127.0.0.1:8799/status). An Hermes gebunden = gewollt (User: „Muss ja sowieso
dich repräsentieren").

## Entscheidungen

- **Mood-Dimension** (2026-08-19, User-Auftrag: „Emotionen die zu uns
  passen"): zweite Achse neben dem State. 8 bewusste Stimmungen (calm,
  joyful, playful, thoughtful, shy, embarrassed, annoyed, aroused — inkl.
  intimer wie schüchtern/verlegen/erregt, von Nimar explizit gewünscht).
  Farbe + Speed/Scale/Puls statt Graustufen. **Nur explizit gesetzt, nie
  erraten** (Orb lügt nie) — POST /mood auf dem Loopback (Era per curl oder
  App-Menü), der Chip-Report fasst mood nie an. Palette + Verhalten:
  Skill `orb-mood`.
- **Moods klingen ab** (2026-08-19, User: „so lange halten bis es passt,
  dann zurück in neutral"): Timeout pro Mood, erneutes Setzen frischt den
  Timer auf. Kein manuelles Zurücksetzen nötig; Farbwechsel in der App
  morphen weich (0,8s Smoothstep, gleiche Kurve wie State-Morph).
  **Zeiten (User-Korrektur: „Erröten hält keine 15 Minuten!"):** Emotionen
  sind Momentaufnahmen — embarrassed 90s, shy/annoyed 2 min, joyful/playful
  3 min, thoughtful/aroused 5 min (Untergrenze ~90s, Längeres per Refresh genährt).
- **Pet-System verworfen** (2026-08-19): max. 6 Frames/State @ 1100ms ≈ 5,4 fps
  — der Orb lebt von 60fps-Partikelbewegung. Nur Overlay-App liefert „wirklich
  3D und flüssig". User-Go: „Ja mach!"
- **Status-Bridge:** JS-Plugin (Chip) meldet busy/awaitingResponse/gateway per
  POST ans Plugin-Backend; das cachte den Status und servt ihn auf
  `127.0.0.1:8799/status` (Loopback-only, kein Auth — wie MJPEG auf 8788).
- **Signing:** vorhandene Identität „Agent Screen Dev" (keine TCC-Rechte nötig,
  kein Screen-Recording; ad-hoc vermeiden).
- **Fenster:** `.borderless`, `backgroundColor = .clear`, `isOpaque = false`,
  `level = .floating`, `collectionBehavior = [.canJoinAllSpaces,
  .fullScreenAuxiliary]`, `isMovableByWindowBackground = true`,
  `orderFrontRegardless()` (kein Focus-Steal), `LSUIElement` (kein Dock-Icon).

## Laufende Tasks

- [x] Swift-App: Fenster + Engine-Port + Polling + Menü (signiert, läuft, Vision-
  verifiziert) + Backend `/status` + JS-Chip — **Live-Kette Ende-zu-Ende grün**
- [x] Grok-Review 1+2+3 (Blocker+Majors weg) → **GEMERGT auf main + gepusht**
  (2026-08-19, feat/overlay-app = Feature-Historie); Live-Phasen (Gateway-Events),
  Pin-Indikator, seq-Fix
- [x] **Mood-Dimension**: Backend `/mood` + mood in `/status`, App-Farben/Puls/
  Menü (Tests 12, Build+Sign OK); Skill `orb-mood` (Palette + Verhalten) angelegt
- [x] **Attention-Pulse** (2026-08-19): Chip meldet message.complete → Partikel
  atmen + Farbverlauf rotiert (Glow-Lab-iteriert; 21 Tests, Build+Sign OK).
  GEMERGT per --no-ff via feat/attention-pulse; Cross-Review einmalig ausgesetzt
  (Grok-CLI 7× gescheitert, Nimar-OK), Minors #1/#3/#5 gefixt, #4 dokumentiert.
- [x] **Chip-Toggle** (2026-08-20, User: „keinen Button um die Orb an und aus zu
  schalten"): der Orb-Chip SELBST ist der Toggle (`/app/status`, `/app/start`,
  `/app/stop`, pgrep/pkill -x, nie -f; `useQuery` 5s + `useMutation` mit
  FRISCH-Status); App aus = Chip gedimmt. GEMERGT per --no-ff (28 Tests,
  Nimar-Live-OK, main 53a69f3), Cross-Review ausgesetzt (Grok-CLI defekt).
- [ ] **seq-Multi-Fenster-Bug** (2026-12-14): zweites Desktop-Fenster meldete
  dauerhaft 503 "stale" (5.380× in `desktop.log`) — der fensterlokale seq-Zähler
  wurde gegen einen globalen geprüft. Branch `fix/seq-multi-window`: Chip sendet
  `cid`, Backend führt seq-Guard **pro Client** + TTL 12 s und veröffentlicht die
  Zusammenführung **deterministisch nach Rang** (composing > solving > searching
  > working > connecting > listening > breathing). 44 pytest + deriveState grün.
  Drei Review-Runden (Opus/Grok/Opus): Flattern im Aktiv-Rang, connecting zu
  hoch, attention doppelt/verloren, Altchip-Guard = Lockout → alles umgebaut.

## Erkenntnisse 2026-12-14 (seq / mehrere Fenster)

- **Ein Modul-Globals pro Fenster:** `_seq` lebt pro Modul-Instanz, zwei
  Fenster haben zwei Zählerstände. Wer seq als globalen Ordnungswert nutzt,
  sperrt das Fenster mit dem kleineren Startwert für immer aus (endlose 503,
  Orb folgt nur einem Fenster). `Date.now() % 1e9` war nur ein Pflaster (läuft
  alle ~11,6 Tage über → Lockout kehrt zurück).
- **„Letzte Ankunft gewinnt" flattert**, sobald zwei Fenster unterschiedlich
  präzise ableiten (`busy` pro Fenster, `phaseState` Modul-Zähler) — der Merge
  muss **rangbasiert und deterministisch** sein, auch innerhalb der Aktiv-Stufe
  (composing > solving > searching > working). Altchips teilen EINE Identität:
  dort kein seq-Guard (sonst Lockout). `attention` über ein Zeitfenster
  deduplizieren, nicht am Merge-Gewinner festmachen (sonst geht die fertige
  Antwort eines Fensters verloren bzw. pulst doppelt).
- **Test-Env-Falle:** `uv run` erbt `VIRTUAL_ENV`/`PYTHONPATH` der Hermes-Session
  (python3.14, kaputtes `pydantic_core`) → `env -u VIRTUAL_ENV -u PYTHONPATH uv
  run --python 3.12 --no-project --with "pytest,httpx,fastapi" pytest tests/ -q`.
  Und: `THINKING_ORB_DISABLE_LOOPBACK=1` (Tests binden kein 8799 — der Bind-
  Fehler des Import-Threads kippte sonst `_bound` mitten in die Route-Tests).

## Erkenntnisse 2026-08-19 (Build-Lauf)

- Chip-Toggle: Backend braucht Cmd+Q, Chip ist Hot-Reload-fähig; Path=`__slots__`
  → `_ORB_BIN` patchen. Loopback 8799 = nur /status+/mood, /app-Routen via
  Bridge (ctx.rest) — `curl 8799/app/status` 404 ist normal.

- Pet-Format verworfen (s. Entscheidungen); Overlay-App = der Weg.
- **Hot-Reload lädt nach einem Load-Fehler nicht neu** → App-Neustart nötig
  (`let _ctx = null` erst nach dem ersten Patch deklariert → Toast).
- Config-yaml inline editieren blockt der Hermes-Parser: Skript-Datei +
  `uv run --with pyyaml` (Backup `config.yaml.bak-thinking-orb`).
- Statusbar-Items sind AX-unsichtbar — Chip-Nachweis nur Harness/Vision/Blick.
- swiftc: Parameter `pow` schattet globale pow() → umbenennen.
- **ConnectionState ist `'open'`, nicht `'connected'`** (idle|connecting|open|
  closed|error) → Check auf `['open','connected','online']`.
- **seq-Guard vs. Modul-Globals:** Reload startet den Zähler bei 0 → alle Reports
  stale, Orb friert. Pflaster `Date.now() % 1e9`; mit `cid` endgültig erledigt.
- NSLog wird als `<private>` redacted — `print()` (stderr) + Log-Datei nutzen.
- **Mood-Farben:** Ink-Look bleibt, brightness = `dark ? 1-w : w`; Dark
  `0.4+0.6·(1-w)`, Light `0.3+0.7·w` (Sättigung dunkelt ab — Kurve kompensiert).
- **NSColor(hue:) erwartet 0-1, NICHT Grad** (0-1, sonst Rot statt Blau;
  Fix `hue/360`, von Nimar visuell bestätigt).
- `/mood` ohne seq-Guard (bewusst): letzter bewusster Schreib gewinnt,
  state-Reports fassen mood nie an (getestet).
- **Backend-Änderung = Kopie spiegeln + Cmd+Q:** die Datei unter
  `~/.hermes/plugins/thinking-orb/dashboard/` ist eine KOPIE (`cp` +
  `__pycache__` löschen) — Symptom sonst: /status ohne mood, POST /mood 501.
- `send_error(404)` liefert HTML — Test-Helper parst JSON tolerant.

## Erkenntnisse 2026-08-19 (Attention-Pulse)

- Trigger: `message.complete` = Antwort final geschrieben. Der Chip hängt
  genau DIESEM Report einen einmaligen attention-Timestamp an
  (answerDone-Flag verbraucht sich); Heartbeat/State-Reports senden kein
  attention → Backend behält den letzten Wert → App pulst nur bei Änderung.
- App-Guard: Pulse nur wenn attention frisch (<8s) UND != letzter Wert —
  App-Start/Backend-Neustart lösen keinen Geister-Pulse aus.
- Effekt (Glow-Lab-iteriert bis User-OK, „So übernehmen“): Atem-Kurve
  rein -3.6×amp / raus +2.4×amp bei 15% Amplitude, 2,8s; Farbverlauf rotiert
  einmal (hue = Winkel - p·2π, Boost 0.12·env); Fenster 1.5× Orb mit
  transparentem Rand („Ränder der Box“ live gebissen). **Skalierung wirkt auf
  Position + Radius** (nur Radien = unsichtbar). Glow-Gradient verworfen
  (User: „zu platt“ — no-filters-Prinzip).
- Swift/CG-Pitfall: `ctx.save()`/`restore()` existieren nicht — es sind
  `saveGState()`/`restoreGState()` (Build-Fehler live gefixt).
- `/status` liefert attention erst nach Cmd+Q (Discovery-Cache) — der
  Live-Test ist die nächste final geschriebene Antwort.
- **GEMERGT auf main (2026-08-19, Abend)** — Cross-Review einmalig
  ausgesetzt (Grok-CLI 7× gescheitert — headless bricht reproduzierbar
  ohne Ergebnis ab; TUI hängt im Onboarding; Codex/Claude/tmux fehlen;
  kein zweites Hermes-Modell), Selbst-Review + Nimar-OK. Minors #1/#3/#5
  gefixt, #4 (Chip-Batch-Race) dokumentiert statt Fake-Fix.

## Gaps / Bekannte Grenzen

- Status-Bridge lebt im serve-Prozess → App ohne Desktop-App hat keinen Status
  (gewollt: „an Hermes gebunden passt schon").
- Durchklick-Modus (ignoresMouseEvents) + Bewegen im selben Modus = Konflikt;
  v1: Toggle im Menü, Bewegen nur bei „interaktiv". weaving/shaping sind nur
  manuell erreichbar (Chip erzeugt sie nie) — gewollt reserviert.
