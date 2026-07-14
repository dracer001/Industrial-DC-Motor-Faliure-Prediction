# DC Motor Health Monitor — Complete Project (v2)

AI-powered real-time DC motor monitoring and predictive maintenance system.
The ESP32 on the motor site communicates with a **remote backend server over WiFi/HTTP** —
no physical USB or serial connection is required.

---

## System Architecture

```
Motor site                        Remote server                  Browser
──────────────────────            ──────────────────────         ──────────
DHT11 ──┐                         Flask + SocketIO               React
INA219 ─┤─► ESP32 ──WiFi──────►  POST /api/data/window ───────►  Dashboard
Vibr ───┘         ◄── HTTP ────   GET  /api/commands             (live charts,
                  summary verdict  AI model inference              window breakdown,
Relay ◄─────────── START/STOP      auto-stop logic                start/stop toggle)
TFT ◄── show pred  (queued cmd)
```

**Communication flow (every `window_seconds`, default 30s):**
1. ESP32 takes one sample per second, buffering into a window
2. ESP32 `POST /api/data/window` → sends the whole array to backend
3. Backend runs per-sample inference (for dashboard) + one aggregated inference (authoritative verdict)
4. Backend returns ONE lightweight summary `{label, tte, conf, severity, running}` to the ESP32
5. ESP32 displays the summary on its TFT
6. ESP32 `GET /api/commands` (every 1s, independent of window) → checks for pending `START`/`STOP`
7. If command pending → ESP32 opens/closes relay immediately and reports the real state back

---

## Project Structure

```
motor_project/
├── README.md
├── dataset/
│   ├── motor_dataset.csv          ← ~3500 rows, 11 classes (voltage-aware)
│   └── Motor_Health_Colab.ipynb   ← Colab training notebook
├── backend/
│   ├── app.py                     ← Flask + SocketIO server (windowed prediction)
│   ├── requirements.txt
│   ├── .env.example
│   └── run.sh
├── frontend/
│   ├── public/index.html
│   ├── src/{index.js, App.js}     ← React dashboard with start/stop toggle
│   └── package.json
└── firmware/
    ├── motor_monitor.ino          ← ESP32 sketch (windowed, WiFi/HTTP)
    └── libraries.txt
```

---

## Phase 1 — Train the Model (Google Colab)

### Motor spec (SWS DC Motor, Daewoo)
- Rated voltage: **12V – 24V** (7–9V acceptable but derated)
- Safe current: **700mA – 1.5A** normal, up to **2A** acceptable, **above 2A is dangerous**
- Below 700mA while otherwise running normally indicates insufficient current draw

### Dataset — 11 classes, ~3500 samples

| Class             | Meaning                                            | Voltage band | TTE (hrs) |
|-------------------|-----------------------------------------------------|--------------|-----------|
| good_contact_12v  | Healthy, running at 12V nominal                      | 10.5–13.5V   | 300–650   |
| good_contact_24v  | Healthy, running at 24V nominal                      | 20–26V       | 300–640   |
| low_voltage_ok    | Derated but acceptable (7–9V range)                  | 5–10.5V      | 120–400   |
| coasting          | Freewheeling after supply cut (back-EMF)             | ~0V          | N/A       |
| no_contact        | Disconnected / off                                   | ~0V          | N/A       |
| low_power         | Undervoltage — can't sustain rotation                | <5V          | 3–35      |
| partial_contact   | Loose/intermittent connection — V & I both erratic   | erratic      | 10–65     |
| degraded          | Wear (any legit voltage) — elevated current/temp     | 10–26.5V     | 60–170    |
| overvoltage       | Exceeds 24V rating                                   | >26V         | 1–18      |
| overload          | Current >2A — mechanical jam                         | any          | 0.5–12    |
| pre_failure       | Imminent breakdown — extreme on all fronts           | erratic      | 0.1–4     |

**v2 fix:** v1 had only 8 classes whose voltage ranges all overlapped 0–12.5V, so the
model learned to mostly ignore voltage and lean on current/vibration instead. Changing
voltage alone had almost no effect on the prediction. v2 gives each class a distinct,
physically-grounded voltage band so the model is now actually sensitive to voltage.

### Steps
1. Open [colab.research.google.com](https://colab.research.google.com) → **File → Upload notebook**
2. Upload `dataset/Motor_Health_Colab.ipynb`
3. Runtime → Change runtime type → **T4 GPU** (optional)
4. Run all cells. Cell 2 prompts you to upload `dataset/motor_dataset.csv`
5. **Cell 8 specifically re-tests the voltage-sensitivity bug** — sweeps voltage from 0V to 35V and confirms the prediction actually changes class as voltage crosses each boundary
6. Cell 10 downloads artifacts:
   - `motor_model_full.keras` → copy to `backend/`
   - `scaler_params.json`     → copy to `backend/`

---

## Phase 2 — Backend Server

### Setup
```bash
cd backend
# Copy motor_model_full.keras and scaler_params.json here first
pip install -r requirements.txt
cp .env.example .env
python app.py
```

Server starts on port **5000**. Make it reachable from the ESP32's network
(LAN IP, open firewall port, or `ngrok http 5000` for quick testing).

### HTTP endpoints — called by ESP32

| Endpoint            | Method | Description                                                   |
|----------------------|--------|----------------------------------------------------------------|
| `/api/data`          | POST   | Single-sample prediction (legacy / quick reading)               |
| `/api/data/window`   | POST   | **Array of samples** → returns one lightweight summary verdict  |
| `/api/commands`      | GET    | Pending `START`/`STOP` command (consumed on read)                |
| `/api/config`        | GET    | Current configured window duration in seconds                   |

### HTTP endpoints — called by dashboard / curl

| Endpoint             | Method | Description                                       |
|-----------------------|--------|-----------------------------------------------------|
| `/api/status`        | GET    | Current motor state + latest reading                |
| `/api/history`       | GET    | Last N readings (`?n=50`)                            |
| `/api/motor/toggle`  | POST   | `{"running": true\|false}` — toggle stop/start        |
| `/api/config`        | POST   | `{"window_seconds": 30}` — change window length       |
| `/api/predict`       | POST   | Manual single-point inference test                    |
| `/api/predict/window`| POST   | Manual window inference test                          |

### WebSocket events — dashboard

| Event           | Direction       | Payload                                                |
|-----------------|-----------------|----------------------------------------------------------|
| `sensor_update` | Server → Client | Single-sample reading + prediction                       |
| `window_update` | Server → Client | Aggregated verdict + full per-sample breakdown            |
| `motor_status`  | Server → Client | `{online, motor_running, stop_source}`                    |
| `config_update` | Server → Client | `{window_seconds}`                                        |
| `alert`         | Server → Client | Anomaly / manual stop / manual start notification         |

### Windowed prediction — how it works
The ESP32 buffers one sample per second for `window_seconds` (default 30, changeable
from the dashboard), then sends the whole array to `/api/data/window`. The backend:
1. Runs **per-sample inference** on every reading (for the dashboard's breakdown chart only)
2. **Mean-aggregates** the window into one feature vector and runs **one inference** on it — this aggregated verdict is authoritative, smoothing out single-sample glitches (e.g. one bad ADC read inside an otherwise-healthy window)
3. Returns only `{label, tte, conf, severity, running}` to the ESP32 — kept deliberately small
4. Pushes the full per-sample breakdown to the dashboard via `window_update` for visualization

### Motor control — single toggle
There's one control: **START / STOP**, reflected as a single toggle button. The ESP32
is the source of truth for actual relay state and reports it with every reading, so the
dashboard never shows a state that conflicts with the hardware. Auto-stop (from anomaly
detection) and manual stop both set the same internal `STOP` command — there's no
separate "reset." If the user restarts manually but the underlying fault is still
present, the next window's prediction will auto-stop it again — this is expected and
will repeat until the fault clears.

### Staleness — "online" and "running" are honest, not sticky
The backend never just freezes on the last value it heard. Every place that reports
`online`/`motor_running` (the REST `/api/status` endpoint, the WebSocket connect
handshake, and the periodic heartbeat broadcast) computes the answer fresh from
`last_seen` at the moment of the request, rather than trusting a flag that's only
updated once a heartbeat tick:

- If no data or status ping has arrived from the ESP32 within `ONLINE_TIMEOUT` (5s),
  the device is presumed **offline** — regardless of what the backend process has
  been running for or what it last knew.
- When offline, `motor_running` is reported as **`null` (unknown)**, not `false`.
  Collapsing "we lost contact" into "it's stopped" would be just as misleading as the
  original bug of leaving it stuck on the last-known value — the honest answer when the
  controller has gone silent is that nobody knows if the motor is still spinning down
  or already stopped.
- The dashboard's toggle button disables itself and shows a grey "status unknown" state
  rather than letting you queue a START/STOP command to a device that might not be there
  to receive it.
- The ESP32 reports its real relay state via `/api/status/ping` every ~2 seconds
  (independent of the window cycle) and immediately again right after any relay change,
  so a manual toggle is typically confirmed on the dashboard within about 1 second.

**Important distinction:** "motor online" depends ONLY on whether the ESP32 hardware
has sent data/pings recently — never on whether your browser's WebSocket happens to be
connected. Closing the laptop lid or a brief WiFi hiccup on the *dashboard* side does
not, by itself, change what the backend reports about the *motor's* connectivity.

### Dashboard self-healing — no manual reload needed
The frontend no longer relies solely on the WebSocket staying open the whole session:
- On every reconnect (not just the first connect), the dashboard re-fetches a full
  snapshot from `/api/status` — so a backgrounded tab, brief WiFi drop, or mobile
  browser throttling its timers (a common cause of silent WebSocket death) no longer
  leaves the UI stuck showing stale data after the connection quietly recovers.
- A fallback poll hits `/api/status` every 4 seconds regardless of WebSocket state, so
  even a connection the browser itself doesn't realize is degraded gets corrected
  within a few seconds — without requiring a page reload.

---

## Phase 3 — Frontend Dashboard

```bash
cd frontend
npm install
npm start        # http://localhost:3000
```

```bash
npm run build    # production build in build/
REACT_APP_BACKEND_URL=http://your-server:5000 npm start   # custom backend URL
```

### Dashboard features (v2)
- **Single toggleable Start/Stop button** — always reflects the real controller state
- **Window duration control** — change the 30-second default live, propagates to ESP32
- **Per-sample breakdown chart** — bar chart colour-coded by severity, shown after each window completes, so you can see if one glitch sample got smoothed over by the aggregated verdict
- All v1 features retained: live sensor cards, voltage/current/temp/vibration charts, history table, alert banners

---

## Phase 4 — Firmware (ESP32) — v3

### Before flashing
```cpp
const char* WIFI_SSID     = "YOUR_WIFI_SSID";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
const char* BACKEND_URL   = "http://192.168.1.100:5000";
```

### Wiring — matches the user's validated `all_sensors.ino` hardware

| Sensor/Device   | ESP32 Pin              |
|-----------------|------------------------|
| TFT CS          | GPIO 5                 |
| TFT RST         | GPIO 2                 |
| TFT DC          | GPIO 27                |
| DHT11 DATA      | GPIO 4                 |
| INA219 SDA      | GPIO 21 (I2C hardware) |
| INA219 SCL      | GPIO 22 (I2C hardware) |
| Vibration (ADC) | GPIO 34 (ADC1 only)    |
| Relay IN        | GPIO 12                |
| Buzzer          | GPIO 13                |

**Display driver is `Adafruit_ST7735`** (via `tft.initR(INITR_BLACKTAB)`), not ST7789 — this
matches the user's working hardware exactly. If your display is genuinely a different
controller, check the part number before changing the driver.

### INA219 calibration
```cpp
ina219.setCalibration_32V_2A();   // matches this motor's 12-24V / up-to-2A rating
```

### Display layout — two auto-rotating screens
The display is a 128×160 ST7735 panel, used in landscape (rotation=1, giving
160×128 usable pixels). Rather than cramming everything onto one dense
screen, the firmware alternates between two simpler screens every
`SCREEN_ROTATE_MS` (default 4000ms):

**Screen A — Status** (the glanceable view)
| Element              | Content                                          |
|-----------------------|---------------------------------------------------|
| Status word           | The AI's current classification, large, colour-coded by severity |
| Supply / current line | e.g. `12.0V supply  -  812mA`                      |
| Confidence / TTE line | e.g. `Confidence 97%  -  TTE 480.0h`               |
| Window progress bar   | Fills up over the current sampling window          |

**Screen B — Live readings** (the detail view)
| Element     | Content                                            |
|-------------|------------------------------------------------------|
| Temperature | Large readout, top-left                              |
| Humidity    | Large readout, top-right                             |
| Voltage     | Large readout, bottom-left — colour flags out-of-range |
| Current     | Large readout, bottom-right — colour flags out-of-range |
| Vibration   | Small line underneath, raw ADC value out of 4095     |

A shared footer (relay state + WiFi/backend link dot) is drawn on both
screens. Each screen's static labels/dividers are drawn once when that
screen becomes active (`drawStatusChrome()` / `drawSensorsChrome()`); every
refresh after that only redraws the values that changed, in place, using
`setTextColor(fg, bg)` so old digits are overwritten cleanly rather than the
whole screen flashing black on every update.

To change how long each screen stays up, edit `SCREEN_ROTATE_MS` in the firmware.

### Buzzer behaviour
The buzzer is silent during normal operation and activates automatically based on
the AI prediction's severity:
- **Silent** — `normal` or `info` severity (motor healthy or off)
- **Slow beep-beep-beep** (500ms interval) — `warning` severity (degraded, partial contact, low power)
- **Fast urgent beep-beep-beep** (150ms interval) — `critical` severity (overload, pre-failure, overvoltage — about to auto-stop)
- Buzzer silences immediately once the motor actually stops — no need to keep alarming after the relay has opened

### Negative-value protection
Voltage and current readings are clamped to ≥0 immediately after reading from the
INA219, before they're added to the window buffer. This is a known INA219 quirk:
near-zero load can occasionally report small negative values (e.g. -0.3mA) due to
shunt resistor noise. The backend also clamps defensively at every ingestion point
as a second layer, in case any other client posts raw uncleaned data.

### How windowing works on the ESP32
- `SAMPLE_INTERVAL_MS` (1000ms) — how often one sample is taken
- `windowSeconds` (default 30, synced from backend every `CONFIG_POLL_MS`) — how long samples accumulate before being sent as a batch
- `MAX_WINDOW_SAMPLES` (120) — safety cap so the buffer can't grow unbounded if the backend is unreachable
- `CMD_POLL_MS` (1s) — START/STOP commands are checked independently of the window cycle, so they respond within ~1 second regardless of window length
- `STATUS_PING_MS` (2s) — **new in v3**: the ESP32 reports its actual relay state every 2 seconds regardless of window timing, fixing the previous lag where the dashboard could wait up to a full window length to learn the relay had flipped

### Libraries (Arduino Library Manager)

| Library                              | Author                  |
|---------------------------------------|--------------------------|
| DHT sensor library                    | Adafruit                 |
| Adafruit INA219                       | Adafruit                 |
| Adafruit GFX Library                  | Adafruit                 |
| Adafruit ST7735 and ST7789 Library    | Adafruit (uses ST7735 driver) |
| ArduinoJson                           | Benoit Blanchon (v6.x)   |
| WiFi, HTTPClient                      | Built-in ESP32 core      |

---

## Testing Without Hardware

Single-point prediction:
```bash
curl -X POST http://localhost:5000/api/predict \
  -H "Content-Type: application/json" \
  -d '{"temperature":32.1,"humidity":67.4,"voltage":11.95,"current":803.2,"vibration":4095}'
```

Window prediction (simulates 5 seconds of readings):
```bash
curl -X POST http://localhost:5000/api/predict/window \
  -H "Content-Type: application/json" \
  -d '{"samples": [
    [32.1, 67.4, 11.95, 803.2, 4095],
    [32.1, 67.4, 11.90, 810.0, 4095],
    [32.2, 67.3, 11.88, 795.5, 4095],
    [32.1, 67.4, 0.0,   0.0,   16],
    [32.1, 67.4, 11.91, 800.1, 4095]
  ]}'
```

Toggle the motor:
```bash
curl -X POST http://localhost:5000/api/motor/toggle -H "Content-Type: application/json" -d '{"running": false}'
curl http://localhost:5000/api/commands     # → {"cmd": "STOP"}
```

Change window duration:
```bash
curl -X POST http://localhost:5000/api/config -H "Content-Type: application/json" -d '{"window_seconds": 15}'
```

Simulate the device going offline (don't send anything for >5 seconds, then check status):
```bash
curl -X POST http://localhost:5000/api/status/ping -H "Content-Type: application/json" -d '{"running": true}'
sleep 6
curl http://localhost:5000/api/status
# → {"online": false, "motor_running": null, "is_stale": true, ...}
# motor_running is null, not false — the backend is honestly reporting
# "unknown" rather than guessing the motor has stopped.
```

---

## Deployment Options

| Option | How |
|--------|-----|
| **Local PC** | `python app.py` on any machine on the same WiFi as the ESP32 |
| **Raspberry Pi** | Same as local PC — low cost always-on server |
| **Cloud VPS** | Open port 5000, set `BACKEND_URL` to public IP |
| **ngrok (testing)** | `ngrok http 5000` — paste the HTTPS URL into `BACKEND_URL` |
