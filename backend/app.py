"""
DC Motor Health Monitor — Flask + SocketIO Backend (v3)
==========================================================
Communicates with ESP32 over WiFi/HTTP (no serial connection).

Endpoints:
  POST /api/data            single-sample prediction (legacy/quick reading)
  POST /api/data/window     array-of-samples prediction (configurable window)
  POST /api/status/ping     ESP32 reports actual relay state every ~2s
  GET  /api/commands        ESP32 polls for pending START/STOP relay command
  GET  /api/config          ESP32 fetches current window duration setting
  POST /api/config          dashboard updates window duration
  POST /api/motor/toggle    dashboard toggles motor stop/start
  GET  /api/status          current full state
  GET  /api/history         recent readings

v3 changes:
  - Added /api/status/ping — fixes dashboard lag on toggle (previously the
    dashboard only learned the relay had flipped on the NEXT full window
    POST, which could be up to window_seconds away)
  - ONLINE_TIMEOUT reduced 8s -> 5s, heartbeat poll 3s -> 1.5s, now that the
    2s status ping gives a much more current signal of ESP32 reachability
  - clamp_nonneg() applied to voltage/current at every ingestion point —
    fixes false low-voltage classifications caused by a single negative
    INA219 glitch sample skewing a window's mean
  - /api/motor/toggle no longer optimistically asserts the new running
    state locally; it queues the command and waits for the ESP32's own
    confirmation via /api/status/ping
"""

import os, json, time, threading, logging, collections
from datetime import datetime
import numpy as np
from flask import Flask, jsonify, request
from flask_socketio import SocketIO
from flask_cors import CORS
from dotenv import load_dotenv

load_dotenv()

logging.basicConfig(level=logging.INFO,
                    format='%(asctime)s [%(levelname)s] %(message)s')
log = logging.getLogger(__name__)

app = Flask(__name__)
app.config['SECRET_KEY'] = os.getenv('SECRET_KEY', 'motor-monitor-secret')
CORS(app, origins='*')
socketio = SocketIO(app, cors_allowed_origins='*', async_mode='eventlet',
                    logger=False, engineio_logger=False)

MODEL_PATH   = os.getenv('MODEL_PATH',  '../model/motor_model_full.keras')
SCALER_PATH  = os.getenv('SCALER_PATH', '../model/scaler_params.json')
HISTORY_SIZE = 300
ANOMALY_TRIP    = True
ANOMALY_CLASSES = {'overload', 'pre_failure', 'overvoltage'}

# The ESP32 sends a status ping every 2s (STATUS_PING_MS in firmware) and a
# window POST every window_seconds (default 30s, user-configurable). The
# device is presumed OFFLINE once last_seen is older than ONLINE_TIMEOUT.
#
# This is intentionally tied to the 2-second PING interval, not to
# window_seconds. If it were tied to the window length instead, a real
# disconnect could take 30+ seconds (or however long the configured window
# is) to surface on the dashboard — exactly the kind of stale "online"
# status that was reported as a bug. The status ping exists specifically so
# offline detection stays fast no matter how long the window is set to.
# Override via ONLINE_TIMEOUT_SECONDS env var if your network has higher
# latency and 5s causes false positives.
ONLINE_TIMEOUT     = int(os.getenv('ONLINE_TIMEOUT_SECONDS', '11'))
HEARTBEAT_INTERVAL = 1     # how often the backend re-checks staleness —
                            # kept shorter than ONLINE_TIMEOUT so the gap
                            # between "device went quiet" and "dashboard
                            # finds out" is at most ~1s, not a full timeout
                            # window's worth of lag

# ── Shared state ──────────────────────────────────────────────────────────────
state = {
    'online':        False,
    'last_seen':     None,
    'motor_running': True,     # True = relay closed / motor energised
    'stop_source':   None,     # 'manual' | 'auto' | None
    'latest':        None,     # latest single-sample reading/prediction
    'latest_window': None,     # latest window summary
    'history':       collections.deque(maxlen=HISTORY_SIZE),
    'pending_cmd':   None,     # 'START' | 'STOP' | None — consumed by ESP32 poll
    'window_seconds': 10,      # configurable window duration — ~10 samples at
                                # 1 sample/sec (informational —
                                # actual windowing happens on the ESP32 side;
                                # this value is just synced so both sides agree)
}
state_lock = threading.Lock()


def is_stale_locked():
    """
    Caller must hold state_lock. Returns True if no data/ping has been
    received from the ESP32 within ONLINE_TIMEOUT seconds — i.e. the device
    is presumed offline regardless of what `state['online']` currently says.
    This is the single definition of staleness; everywhere the backend
    reports online/running status reads through this, instead of trusting a
    flag that's only re-checked once every heartbeat tick.
    """
    if not state['last_seen']:
        return True
    last = datetime.fromisoformat(state['last_seen'].rstrip('Z'))
    return (datetime.utcnow() - last).total_seconds() > ONLINE_TIMEOUT


def get_effective_state_locked():
    """
    Caller must hold state_lock. Returns the dict the dashboard should
    actually see, with staleness applied:
      - online=False once the device has gone quiet for ONLINE_TIMEOUT
      - motor_running becomes None (UNKNOWN) when stale — we genuinely do
        not know if the motor is still running or already stopped once the
        ESP32 itself has gone silent. Reporting it as False here would be
        just as wrong as the previous bug of leaving it stuck on True: the
        honest answer when the device is unreachable is "unknown", not a
        guess in either direction.
      - latest / latest_window become None when stale — otherwise every
        caller (including /api/status, which the dashboard falls back to
        polling every few seconds) keeps re-serving the last reading
        forever, making a motor that's been powered off for ten minutes
        still look like it's live-streaming data. No fresh telemetry is
        coming in, so there is nothing current to report.
    """
    stale = is_stale_locked()
    return {
        'online':        False if stale else state['online'],
        'motor_running': None  if stale else state['motor_running'],
        'stop_source':   state['stop_source'],
        'is_stale':      stale,
        'latest':        None if stale else state['latest'],
        'latest_window': None if stale else state['latest_window'],
    }

# ── Model ─────────────────────────────────────────────────────────────────────
model        = None
scaler_mean  = None
scaler_scale = None
CLASS_NAMES  = []

def load_model():
    global model, scaler_mean, scaler_scale, CLASS_NAMES
    try:
        import tensorflow as tf
        model = tf.keras.models.load_model(MODEL_PATH)
        log.info(f"Model loaded: {MODEL_PATH}")
    except Exception as e:
        log.warning(f"Model not loaded ({e}) — inference disabled")

    try:
        with open(SCALER_PATH) as f:
            sp = json.load(f)
        scaler_mean  = np.array(sp['mean'],  dtype=np.float32)
        scaler_scale = np.array(sp['scale'], dtype=np.float32)
        CLASS_NAMES  = sp['classes']
        log.info(f"Scaler loaded — classes: {CLASS_NAMES}")
    except Exception as e:
        log.warning(f"Scaler not loaded: {e}")


def run_inference(temp, hum, volt, curr, vib):
    """Single-point inference. Returns (label, confidence, tte_hours) or None."""
    if model is None or scaler_mean is None:
        return None
    try:
        x = np.array([[temp, hum, volt, curr, vib]], dtype=np.float32)
        x = (x - scaler_mean) / scaler_scale
        preds = model.predict(x, verbose=0)
        cls_probs, tte_raw = preds[0], preds[1]
        idx = int(np.argmax(cls_probs[0]))
        return CLASS_NAMES[idx], float(cls_probs[0][idx]), float(tte_raw[0][0])
    except Exception as e:
        log.error(f"Inference error: {e}")
        return None


def run_batch_inference(samples):
    """
    Batch inference for a window of samples.
    samples: list of [temp, hum, volt, curr, vib]
    Returns list of (label, confidence, tte) — one per sample.
    """
    if model is None or scaler_mean is None or not samples:
        return []
    try:
        x = np.array(samples, dtype=np.float32)
        x = (x - scaler_mean) / scaler_scale
        preds = model.predict(x, verbose=0)
        cls_probs, tte_raw = preds[0], preds[1]
        out = []
        for i in range(len(samples)):
            idx = int(np.argmax(cls_probs[i]))
            out.append((CLASS_NAMES[idx], float(cls_probs[i][idx]), float(tte_raw[i][0])))
        return out
    except Exception as e:
        log.error(f"Batch inference error: {e}")
        return []


def aggregate_window(samples):
    """Mean-aggregate a window of [temp,hum,volt,curr,vib] samples into one vector.
    Smooths out single-sample glitches (e.g. one bad ADC read) so the window-level
    verdict reflects the dominant condition over the period, not a momentary blip."""
    arr = np.array(samples, dtype=np.float32)
    means = arr.mean(axis=0)

    # Voltage-specific min/max/trend: a mean alone can't distinguish "voltage was
    # basically flat this whole window" from "voltage fell steadily throughout the
    # window" — and that distinction is exactly what tells a real degrading
    # connection apart from noise. volt is column index 2.
    volt_col = arr[:, 2]
    volt_min, volt_max = float(volt_col.min()), float(volt_col.max())
    first_half_avg = float(volt_col[:max(1, len(volt_col)//2)].mean())
    second_half_avg = float(volt_col[max(1, len(volt_col)//2):].mean())
    drop = first_half_avg - second_half_avg
    if drop > 0.3:
        volt_trend = 'declining'
    elif drop < -0.3:
        volt_trend = 'rising'
    else:
        volt_trend = 'stable'

    return means, {'volt_min': volt_min, 'volt_max': volt_max, 'volt_trend': volt_trend}


# ── Helpers ───────────────────────────────────────────────────────────────────
SEVERITY_MAP = {
    'good_contact_12v': 'normal',
    'good_contact_24v': 'normal',
    'low_voltage_ok':   'info',
    'coasting':         'info',
    'no_contact':       'info',
    'low_power':        'warning',
    'partial_contact':  'warning',
    'degraded':         'warning',
    'overvoltage':      'critical',
    'overload':         'critical',
    'pre_failure':      'critical',
    'unknown':          'info',
}
CONDITION_MAP = {
    'good_contact_12v': 'Motor running normally at 12V nominal supply.',
    'good_contact_24v': 'Motor running normally at 24V nominal supply.',
    'low_voltage_ok':   'Running at reduced voltage (7-9V) — acceptable but derated.',
    'coasting':         'Motor freewheeling — supply removed, decelerating.',
    'no_contact':       'Motor disconnected or switched off.',
    'low_power':        'Voltage below 5V — insufficient to sustain rotation.',
    'partial_contact':  'Intermittent/loose connection detected.',
    'degraded':         'Wear detected — elevated temperature and current draw.',
    'overvoltage':      'Voltage exceeds 24V rating — risk of insulation damage.',
    'overload':         'Current exceeds 2A — mechanical overload or jam.',
    'pre_failure':      'Imminent failure — shut down immediately.',
    'unknown':          'Waiting for model inference...',
}
def get_severity(label):  return SEVERITY_MAP.get(label, 'info')
def get_condition(label): return CONDITION_MAP.get(label, '')


def get_contact_state(label, severity):
    """
    Collapses the model's fine-grained labels into the 3 fault tiers the
    ESP32 firmware drives its buzzer pattern / relay behaviour from:
      - 'critical'        severity == 'critical' (overvoltage/overload/pre_failure)
                           -> continuous buzzer, immediate trip + recheck cycle
      - 'no_contact'       label == 'no_contact' (e.g. battery/lead disconnected)
                           -> slow single-beep-per-10s, relay left alone
      - 'partial_contact'  any other non-critical, non-normal condition
                           (partial_contact, degraded, low_power, low_voltage_ok...)
                           -> double-beep-per-5s, relay gently oscillates on/off/10s
      - 'normal'           everything else (good contact, coasting, unknown)
    This is intentionally coarser than SEVERITY_MAP — it exists purely to
    pick a hardware behaviour, not to describe the condition to a human.
    """
    if severity == 'critical':
        return 'critical'
    if label == 'no_contact':
        return 'no_contact'
    if severity == 'warning':
        return 'partial_contact'
    return 'normal'


def clamp_nonneg(value):
    """Voltage and current can never be physically negative for this motor.
    INA219 shunt noise occasionally reports small negative values near zero
    load — clamp them here as a second line of defense (the ESP32 already
    clamps before sending, but this protects any direct API callers too,
    e.g. /api/predict used for manual testing)."""
    return max(0.0, value)


# ── Heartbeat ─────────────────────────────────────────────────────────────────
def heartbeat():
    """
    Polls staleness every HEARTBEAT_INTERVAL seconds. Whenever the computed
    effective state (online / motor_running / is_stale) actually changes
    from what was last broadcast, push an update immediately rather than
    waiting for the next scheduled tick — this keeps the dashboard's
    "online" and "running" indicators tightly synced to reality instead of
    drifting for up to a full heartbeat interval.
    """
    last_broadcast = {'online': None, 'motor_running': None, 'is_stale': None}
    while True:
        time.sleep(HEARTBEAT_INTERVAL)
        with state_lock:
            eff = get_effective_state_locked()
            # If staleness just kicked in, also clear the stale online flag
            # and the last known reading in the underlying state so a
            # reconnect starts clean rather than briefly flashing old data
            # before the next real reading arrives.
            if eff['is_stale'] and state['online']:
                state['online']        = False
                state['latest']        = None
                state['latest_window'] = None

        changed = (eff['online'] != last_broadcast['online'] or
                   eff['motor_running'] != last_broadcast['motor_running'] or
                   eff['is_stale'] != last_broadcast['is_stale'])
        if changed:
            last_broadcast = {
                'online': eff['online'],
                'motor_running': eff['motor_running'],
                'is_stale': eff['is_stale'],
            }
            socketio.emit('motor_status', {
                'online':        eff['online'],
                'motor_running': eff['motor_running'],
                'stop_source':   eff['stop_source'],
                'is_stale':      eff['is_stale'],
                'latest':        eff['latest'],
                'latest_window': eff['latest_window'],
            })


# ── Core ingestion (single sample) ────────────────────────────────────────────
def ingest_single(temp, hum, volt, curr, vib):
    # Defense-in-depth clamp — voltage/current can't be physically negative
    volt = clamp_nonneg(volt)
    curr = clamp_nonneg(curr)

    label, confidence, tte = run_inference(temp, hum, volt, curr, vib) or ('unknown', 0.0, 0.0)
    severity, condition = get_severity(label), get_condition(label)
    contact_state = get_contact_state(label, severity)
    ts = datetime.utcnow().isoformat() + 'Z'

    payload = {
        'timestamp': ts,
        'mode': 'single',
        'sensors': {
            'temperature': round(temp, 1), 'humidity': round(hum, 1),
            'voltage': round(volt, 3), 'current': round(curr, 1), 'vibration': int(vib),
        },
        'prediction': {
            'label': label, 'confidence': round(confidence*100, 1),
            'tte_hours': round(tte, 1), 'severity': severity, 'condition': condition,
            'state': contact_state,
        },
        'motor': {'online': True, 'running': state['motor_running'], 'stop_source': state['stop_source']},
    }

    auto_stopped = _maybe_auto_stop(label, ts)
    if auto_stopped:
        payload['motor']['running']     = False
        payload['motor']['stop_source'] = 'auto'

    with state_lock:
        state['online']    = True
        state['last_seen'] = ts
        state['latest']    = payload
        state['history'].append(payload)

    socketio.emit('sensor_update', payload)
    if auto_stopped:
        socketio.emit('alert', {
            'type': 'anomaly', 'label': label,
            'message': f'Auto-stop: {label} detected — motor de-energised.', 'ts': ts,
        })

    return {'label': label, 'tte': round(tte, 1), 'conf': round(confidence*100, 1),
            'severity': severity, 'state': contact_state, 'running': state['motor_running']}


def ingest_window(samples):
    """
    samples: list of [temp, hum, volt, curr, vib]  (e.g. 30 seconds of readings)
    Returns: window summary dict (sent back to ESP32) AND full per-sample
             breakdown (pushed to dashboard via WebSocket only — NOT sent to MCU,
             to keep the payload back to the ESP32 small).
    """
    if not samples:
        return {'error': 'empty window'}, None

    # Defense-in-depth clamp — applied per-sample BEFORE aggregation.
    # A single negative-voltage or negative-current glitch (INA219 shunt
    # noise near zero load) would otherwise pull the window's MEAN down,
    # which is exactly what was causing healthy 12V/24V windows to be
    # misclassified as low_voltage_ok. Clamping each sample first means
    # one bad reading can no longer drag the whole window's verdict down.
    samples = [[s[0], s[1], clamp_nonneg(s[2]), clamp_nonneg(s[3]), s[4]] for s in samples]

    # Per-sample predictions — used for the dashboard breakdown chart only
    per_sample = run_batch_inference(samples)

    # Window-level verdict — mean-aggregate then run ONE inference
    agg, volt_stats = aggregate_window(samples)
    label, confidence, tte = run_inference(*agg) or ('unknown', 0.0, 0.0)
    severity, condition = get_severity(label), get_condition(label)
    contact_state = get_contact_state(label, severity)
    ts = datetime.utcnow().isoformat() + 'Z'

    window_payload = {
        'timestamp': ts,
        'mode': 'window',
        'window_size': len(samples),
        'aggregated_sensors': {
            'temperature': round(float(agg[0]), 1), 'humidity': round(float(agg[1]), 1),
            'voltage': round(float(agg[2]), 3), 'current': round(float(agg[3]), 1),
            'vibration': int(agg[4]),
            'voltage_min': round(volt_stats['volt_min'], 3),
            'voltage_max': round(volt_stats['volt_max'], 3),
            'voltage_trend': volt_stats['volt_trend'],
        },
        'summary_prediction': {
            'label': label, 'confidence': round(confidence*100, 1),
            'tte_hours': round(tte, 1), 'severity': severity, 'condition': condition,
            'state': contact_state,
        },
        'per_sample': [
            {
                'sample_index': i,
                'sensors': {
                    'temperature': round(s[0],1), 'humidity': round(s[1],1),
                    'voltage': round(s[2],3), 'current': round(s[3],1), 'vibration': int(s[4]),
                },
                'prediction': {
                    'label': ps[0], 'confidence': round(ps[1]*100,1), 'tte_hours': round(ps[2],1),
                    'severity': get_severity(ps[0]),
                } if ps else None,
            }
            for i, (s, ps) in enumerate(zip(samples, per_sample))
        ],
        'motor': {'online': True, 'running': state['motor_running'], 'stop_source': state['stop_source']},
    }

    auto_stopped = _maybe_auto_stop(label, ts)
    if auto_stopped:
        window_payload['motor']['running']     = False
        window_payload['motor']['stop_source'] = 'auto'

    with state_lock:
        state['online']        = True
        state['last_seen']     = ts
        state['latest_window'] = window_payload
        state['history'].append(window_payload)

    # Full breakdown goes to dashboard
    socketio.emit('window_update', window_payload)
    if auto_stopped:
        socketio.emit('alert', {
            'type': 'anomaly', 'label': label,
            'message': f'Auto-stop: {label} detected over {len(samples)}-sample window.', 'ts': ts,
        })

    # ESP32 only gets the lightweight summary
    mcu_response = {
        'label': label, 'tte': round(tte, 1), 'conf': round(confidence*100, 1),
        'severity': severity, 'state': contact_state, 'running': state['motor_running'],
    }
    return mcu_response, window_payload


def _maybe_auto_stop(label, ts):
    """Trip the motor automatically if an anomaly class is detected.
    Returns True if this call caused a state transition to stopped."""
    if not ANOMALY_TRIP or label not in ANOMALY_CLASSES:
        return False
    with state_lock:
        if state['motor_running']:
            log.warning(f"AUTO-STOP: {label}")
            state['motor_running'] = False
            state['stop_source']   = 'auto'
            state['pending_cmd']   = 'STOP'
            return True
    return False


# ── REST: data ingestion ──────────────────────────────────────────────────────
@app.route('/api/data', methods=['POST'])
def api_data():
    """Single-sample prediction (legacy / quick reading)."""
    body = request.get_json(force=True, silent=True) or {}
    required = ('temp', 'hum', 'volt', 'curr', 'vib')
    if not all(k in body for k in required):
        return jsonify({'error': 'Missing fields', 'required': list(required)}), 400
    try:
        result = ingest_single(
            float(body['temp']), float(body['hum']),
            float(body['volt']), float(body['curr']), int(body['vib'])
        )
        return jsonify(result)
    except Exception as e:
        log.error(f"/api/data error: {e}")
        return jsonify({'error': str(e)}), 500


@app.route('/api/data/window', methods=['POST'])
def api_data_window():
    """
    Window prediction. Expects:
      {"samples": [[temp,hum,volt,curr,vib], [temp,hum,volt,curr,vib], ...]}
    Returns the lightweight MCU summary (full breakdown goes to dashboard via WebSocket).
    """
    body = request.get_json(force=True, silent=True) or {}
    samples = body.get('samples')
    if not samples or not isinstance(samples, list):
        return jsonify({'error': 'samples array required'}), 400
    try:
        clean = [[float(s[0]), float(s[1]), float(s[2]), float(s[3]), int(s[4])] for s in samples]
    except (IndexError, ValueError, TypeError) as e:
        return jsonify({'error': f'Malformed sample: {e}'}), 400

    mcu_response, _ = ingest_window(clean)
    return jsonify(mcu_response)


@app.route('/api/status/ping', methods=['POST'])
def api_status_ping():
    """
    ESP32 calls this every ~2 seconds (independent of the window cycle) to
    report its ACTUAL relay state and prove it's still alive. This fixes two
    problems:
      1. Toggle lag — without this, the dashboard only learned the relay had
         flipped on the next full window POST, which could be up to
         `window_seconds` away (e.g. 30s). This ping reports within ~2s.
      2. Stale "online" — a window POST only arrives once per window, so if
         the ESP32 is unplugged mid-window the backend would keep showing
         "online" for the rest of that window. This ping refreshes
         `last_seen` far more often, so disconnects are caught quickly.

    Body: {"running": true|false}
    """
    body = request.get_json(force=True, silent=True) or {}
    if 'running' not in body:
        return jsonify({'error': 'running (bool) required'}), 400

    actual_running = bool(body['running'])
    live = body.get('live')   # optional near-real-time sensor snapshot, piggybacked on this ping
    ts = datetime.utcnow().isoformat() + 'Z'

    with state_lock:
        state['online']    = True
        state['last_seen'] = ts
        # The ESP32 is the source of truth for relay state. If it reports a
        # state that differs from what the dashboard last knew (e.g. a
        # manual toggle just took effect, or an auto-stop the dashboard
        # hasn't heard about yet), adopt it immediately. Note: pending_cmd
        # is intentionally left alone here — it's consumed exclusively by
        # /api/commands on the ESP32's own poll, so a fresh ping shouldn't
        # also clear a command the device hasn't fetched yet.
        state_changed = (state['motor_running'] != actual_running)
        state['motor_running'] = actual_running
        if actual_running:
            state['stop_source'] = None

    if state_changed:
        socketio.emit('motor_status', {
            'online': True,
            'motor_running': actual_running,
            'stop_source': state['stop_source'],
            'is_stale': False,
        })

    # Near-real-time telemetry, decoupled from both the window cycle (every
    # window_seconds) and from the state-change gating above (every ping,
    # ~2s, regardless of whether the relay flipped). This is what closes the
    # reporting gap that made a real, gradual voltage decline look like a
    # sudden jump between window uploads — the dashboard now sees it as it
    # actually happens, not just at the start and end of a window.
    if live and all(k in live for k in ('volt', 'curr', 'vib')):
        try:
            socketio.emit('live_reading', {
                'timestamp':    ts,
                'voltage':      float(live['volt']),
                'voltage_raw':  float(live.get('volt_raw', live['volt'])),
                'current':      float(live['curr']),
                'vibration':    int(live['vib']),
            })
        except (TypeError, ValueError):
            pass   # malformed live block — don't fail the whole ping over it

    return jsonify({'ok': True})


@app.route('/api/commands', methods=['GET'])
def api_commands():
    """ESP32 polls this to check for pending START/STOP. Command is consumed on read."""
    with state_lock:
        cmd = state['pending_cmd']
        state['pending_cmd'] = None
    return jsonify({'cmd': cmd})


@app.route('/api/config', methods=['GET'])
def api_config_get():
    """ESP32 fetches the current configured window duration."""
    with state_lock:
        return jsonify({'window_seconds': state['window_seconds']})


@app.route('/api/config', methods=['POST'])
def api_config_set():
    """Dashboard updates the window duration (propagates to ESP32 on its next poll)."""
    body = request.get_json(force=True, silent=True) or {}
    seconds = body.get('window_seconds')
    if not isinstance(seconds, (int, float)) or seconds <= 0:
        return jsonify({'error': 'window_seconds must be a positive number'}), 400
    with state_lock:
        state['window_seconds'] = int(seconds)
    socketio.emit('config_update', {'window_seconds': int(seconds)})
    return jsonify({'ok': True, 'window_seconds': int(seconds)})


# ── REST: motor control (toggleable stop/start) ───────────────────────────────
@app.route('/api/motor/toggle', methods=['POST'])
def api_motor_toggle():
    """
    Single toggleable control. Body: {"running": true|false}
    The ESP32 is the sole source of truth for actual relay state. This
    endpoint only QUEUES the command — it does NOT assert the new state
    locally. The dashboard's displayed state changes only when the ESP32
    confirms it via /api/status/ping (sent every ~2s) or the next window
    update, so there is never a moment where the dashboard shows a state
    the hardware hasn't actually reached.
    """
    body = request.get_json(force=True, silent=True) or {}
    want_running = body.get('running')
    if want_running is None:
        return jsonify({'error': 'running (bool) required'}), 400

    with state_lock:
        state['pending_cmd'] = 'START' if want_running else 'STOP'
        if not want_running:
            state['stop_source'] = 'manual'
        # No optimistic update here — wait for ESP32 confirmation via
        # /api/status/ping, which arrives within ~2 seconds.

    socketio.emit('alert', {
        'type':    'manual_start' if want_running else 'manual_stop',
        'message': f"Motor {'start' if want_running else 'stop'} requested — waiting for controller to confirm.",
        'ts':      datetime.utcnow().isoformat() + 'Z',
    })
    return jsonify({'ok': True, 'queued_cmd': state['pending_cmd']})


@app.route('/api/status', methods=['GET'])
def api_status():
    with state_lock:
        eff = get_effective_state_locked()
        return jsonify({
            'online':        eff['online'],
            'motor_running': eff['motor_running'],   # None when device is stale/unreachable
            'stop_source':   eff['stop_source'],
            'is_stale':      eff['is_stale'],
            'latest':        eff['latest'],
            'latest_window': eff['latest_window'],
            'window_seconds': state['window_seconds'],
            'timestamp':     datetime.utcnow().isoformat() + 'Z',
        })


@app.route('/api/history', methods=['GET'])
def api_history():
    limit = min(int(request.args.get('n', 50)), HISTORY_SIZE)
    with state_lock:
        data = list(state['history'])[-limit:]
    return jsonify({'count': len(data), 'data': data})


@app.route('/api/predict', methods=['POST'])
def api_predict():
    """Manual single-point inference test — no hardware needed."""
    body = request.get_json(force=True)
    try:
        inf = run_inference(
            float(body['temperature']), float(body['humidity']),
            clamp_nonneg(float(body['voltage'])), clamp_nonneg(float(body['current'])),
            int(body['vibration'])
        )
        if not inf:
            return jsonify({'error': 'Model not loaded'}), 503
        label, conf, tte = inf
        return jsonify({
            'label': label, 'confidence': round(conf*100, 1), 'tte_hours': round(tte, 1),
            'severity': get_severity(label), 'condition': get_condition(label),
        })
    except (KeyError, ValueError) as e:
        return jsonify({'error': str(e)}), 400


@app.route('/api/predict/window', methods=['POST'])
def api_predict_window():
    """Manual window inference test. Body: {"samples": [[t,h,v,c,b], ...]}"""
    body = request.get_json(force=True, silent=True) or {}
    samples = body.get('samples')
    if not samples:
        return jsonify({'error': 'samples array required'}), 400
    try:
        clean = [[float(s[0]), float(s[1]), float(s[2]), float(s[3]), int(s[4])] for s in samples]
    except (IndexError, ValueError, TypeError) as e:
        return jsonify({'error': f'Malformed sample: {e}'}), 400
    mcu_response, full = ingest_window(clean)
    return jsonify({'mcu_response': mcu_response, 'full_breakdown': full})


# ── WebSocket ─────────────────────────────────────────────────────────────────
@socketio.on('connect')
def on_connect():
    log.info(f"Dashboard connected: {request.sid}")
    with state_lock:
        eff = get_effective_state_locked()
        socketio.emit('motor_status', {
            'online': eff['online'],
            'motor_running': eff['motor_running'],   # None when stale
            'stop_source': eff['stop_source'],
            'is_stale': eff['is_stale'],
            'latest': eff['latest'],
            'latest_window': eff['latest_window'],
            'window_seconds': state['window_seconds'],
        }, to=request.sid)

@socketio.on('disconnect')
def on_disconnect():
    log.info(f"Dashboard disconnected: {request.sid}")


# ── Entry point ───────────────────────────────────────────────────────────────
if __name__ == '__main__':
    load_model()
    threading.Thread(target=heartbeat, daemon=True).start()
    port = int(os.getenv('PORT', 5000))
    log.info(f"Motor Health Monitor backend starting on :{port}")
    socketio.run(app, host='0.0.0.0', port=port, debug=False)
