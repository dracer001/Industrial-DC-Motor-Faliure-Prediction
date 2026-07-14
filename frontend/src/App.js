import React, { useEffect, useRef, useCallback } from 'react';
import { io } from 'socket.io-client';
import {
  LineChart, Line, AreaChart, Area, BarChart, Bar,
  XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, Legend, Cell
} from 'recharts';
import {
  Activity, Thermometer, Droplets, Zap, Radio,
  AlertTriangle, CheckCircle, WifiOff, Power,
  Bell, XCircle, TrendingDown, Clock, Settings, Layers
} from 'lucide-react';

const BACKEND = process.env.REACT_APP_BACKEND_URL || 'http://localhost:5000';
const MAX_HISTORY = 80;

const SEVERITY_STYLES = {
  normal:   { bg: '#052e16', border: '#22c55e', text: '#4ade80', badge: '#16a34a' },
  info:     { bg: '#0c1a2e', border: '#38bdf8', text: '#7dd3fc', badge: '#0284c7' },
  warning:  { bg: '#2d1b00', border: '#f59e0b', text: '#fbbf24', badge: '#d97706' },
  critical: { bg: '#2d0000', border: '#ef4444', text: '#f87171', badge: '#dc2626' },
};

const LABEL_ICONS = {
  good_contact_12v: '✅', good_contact_24v: '✅', low_voltage_ok: 'ℹ️',
  coasting: '🔄', no_contact: '🔌', low_power: '🔋',
  partial_contact: '⚡', degraded: '⚠️', overvoltage: '⚡',
  overload: '🔥', pre_failure: '🚨', unknown: '❓',
};

const T = {
  bg: '#0a0e1a', surface: '#111827', panel: '#1a2235', border: '#1e3a5f',
  accent: '#38bdf8', green: '#22c55e', yellow: '#f59e0b', orange: '#f97316',
  red: '#ef4444', white: '#f1f5f9', muted: '#64748b', muted2: '#94a3b8',
};

function fmtTime(isoStr) {
  if (!isoStr) return '--:--:--';
  return new Date(isoStr).toLocaleTimeString();
}
function sev(label) {
  if (!label) return 'info';
  if (['overload','pre_failure','overvoltage'].includes(label)) return 'critical';
  if (['degraded','partial_contact','low_power'].includes(label)) return 'warning';
  if (['good_contact_12v','good_contact_24v'].includes(label)) return 'normal';
  return 'info';
}

// ── Sub-components ────────────────────────────────────────────────────────────
function SensorCard({ icon: Icon, label, value, unit, color, sub }) {
  return (
    <div style={{ background: T.panel, border: `1px solid ${T.border}`, borderRadius: 12,
      padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
      <div style={{ display:'flex', alignItems:'center', gap:8 }}>
        <Icon size={16} color={color || T.accent} />
        <span style={{ fontSize:11, color: T.muted, textTransform:'uppercase', letterSpacing:'0.06em' }}>{label}</span>
      </div>
      <div style={{ display:'flex', alignItems:'baseline', gap:5 }}>
        <span style={{ fontSize: 26, fontWeight: 700, color: color || T.white, fontVariantNumeric:'tabular-nums' }}>
          {value ?? '—'}
        </span>
        <span style={{ fontSize:13, color: T.muted2 }}>{unit}</span>
      </div>
      {sub && <span style={{ fontSize:11, color: T.muted }}>{sub}</span>}
    </div>
  );
}

function StatusBadge({ label, confidence }) {
  const s = sev(label);
  const styles = SEVERITY_STYLES[s] || SEVERITY_STYLES.info;
  return (
    <span style={{ background: styles.badge, color: '#fff', borderRadius: 8, padding: '3px 10px',
      fontSize: 12, fontWeight: 600, letterSpacing: '0.03em' }}>
      {LABEL_ICONS[label] || ''} {label?.replace(/_/g,' ').toUpperCase()}
      {confidence ? `  ${confidence}%` : ''}
    </span>
  );
}

function AlertBanner({ alerts, onDismiss }) {
  if (!alerts.length) return null;
  const latest = alerts[alerts.length - 1];
  const isError = latest.type === 'anomaly';
  return (
    <div style={{ background: isError ? '#3b0000' : '#0c2240',
      border: `1px solid ${isError ? T.red : T.accent}`, borderRadius: 10, padding: '10px 16px',
      display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
      {isError ? <AlertTriangle size={18} color={T.red} /> : <Bell size={18} color={T.accent} />}
      <span style={{ flex:1, fontSize:13, color: isError ? '#fca5a5' : '#bae6fd' }}>{latest.message}</span>
      <span style={{ fontSize:11, color: T.muted }}>{fmtTime(latest.ts)}</span>
      <button onClick={onDismiss} style={{ background:'none', border:'none', cursor:'pointer', color: T.muted, padding:2 }}>
        <XCircle size={16} />
      </button>
    </div>
  );
}

// ── Single toggleable Stop/Start switch ───────────────────────────────────────
// Reflects the ACTUAL motor state reported by the controller — never a locally
// guessed state — so there is no conflict between dashboard and hardware.
function MotorToggle({ running, stopSource, onToggle, pending, isStale }) {
  // running is tri-state: true (running) | false (confirmed stopped) | null (unknown/stale)
  const unknown = running === null || isStale;

  const bg = unknown
    ? 'linear-gradient(135deg,#374151,#4b5563)'
    : running
      ? 'linear-gradient(135deg,#14532d,#16a34a)'
      : 'linear-gradient(135deg,#7f1d1d,#dc2626)';
  const borderColor = unknown ? T.muted : running ? T.green : T.red;
  const label = unknown
    ? 'MOTOR STATUS UNKNOWN — device unreachable'
    : running
      ? 'MOTOR RUNNING — Tap to STOP'
      : 'MOTOR STOPPED — Tap to START';

  return (
    <div style={{ display:'flex', flexDirection:'column', gap:10 }}>
      <button
        onClick={() => onToggle(!running)}
        disabled={pending || unknown}
        title={unknown ? "Can't send a command — the controller hasn't reported in recently" : undefined}
        style={{
          position: 'relative',
          background: bg,
          color: '#fff',
          border: `1px solid ${borderColor}`,
          borderRadius: 12,
          padding: '16px 24px',
          fontWeight: 800,
          fontSize: 16,
          cursor: (pending || unknown) ? 'not-allowed' : 'pointer',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 10,
          transition: 'all 0.2s',
          boxShadow: unknown ? 'none' : `0 4px 16px ${running ? 'rgba(22,163,74,0.35)' : 'rgba(220,38,38,0.35)'}`,
          opacity: (pending || unknown) ? 0.75 : 1,
          minWidth: 200,
        }}
      >
        <Power size={20} />
        {label}
      </button>
      {unknown && (
        <div style={{ display:'flex', alignItems:'center', gap:6, padding:'6px 12px', borderRadius:8,
          background: '#1f2937', border: `1px solid ${T.muted}`, fontSize:12, color: T.muted2 }}>
          <WifiOff size={13} />
          No recent data from the controller — last known state may be outdated
        </div>
      )}
      {!unknown && !running && stopSource && (
        <div style={{ display:'flex', alignItems:'center', gap:6, padding:'6px 12px', borderRadius:8,
          background: stopSource==='auto' ? '#2d0000' : '#1a0a2e',
          border: `1px solid ${stopSource==='auto' ? T.red : T.accent}`,
          fontSize:12, color: stopSource==='auto' ? '#fca5a5' : '#bae6fd' }}>
          <AlertTriangle size={13} />
          Stopped by: {stopSource==='auto' ? 'Auto (anomaly detected)' : 'Manual'}
        </div>
      )}
    </div>
  );
}

function WindowConfigPanel({ windowSeconds, onUpdate }) {
  const [local, setLocal] = React.useState(windowSeconds);
  useEffect(() => setLocal(windowSeconds), [windowSeconds]);
  return (
    <div style={{ display:'flex', alignItems:'center', gap:10, flexWrap:'wrap' }}>
      <Layers size={14} color={T.muted} />
      <span style={{ fontSize:12, color: T.muted }}>Window duration</span>
      <input
        type="number" min={5} max={300} value={local}
        onChange={e => setLocal(e.target.value)}
        style={{ width:60, background: T.surface, border:`1px solid ${T.border}`,
          borderRadius:6, color: T.white, padding:'4px 8px', fontSize:13 }}
      />
      <span style={{ fontSize:12, color: T.muted }}>sec</span>
      <button
        onClick={() => onUpdate(Number(local))}
        style={{ background: T.accent, color:'#001', border:'none', borderRadius:6,
          padding:'4px 12px', fontSize:12, fontWeight:600, cursor:'pointer' }}
      >
        Apply
      </button>
    </div>
  );
}

function ChartPanel({ title, data, lines, yLabel, height=180 }) {
  return (
    <div style={{ background: T.panel, border: `1px solid ${T.border}`, borderRadius: 12, padding: '14px 16px' }}>
      <p style={{ fontSize:12, color: T.muted, marginBottom:8, textTransform:'uppercase', letterSpacing:'0.06em' }}>{title}</p>
      <ResponsiveContainer width="100%" height={height}>
        <AreaChart data={data} margin={{ top:4, right:8, left:-20, bottom:0 }}>
          <defs>
            {lines.map(l => (
              <linearGradient key={l.key} id={`g_${l.key}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor={l.color} stopOpacity={0.3} />
                <stop offset="95%" stopColor={l.color} stopOpacity={0} />
              </linearGradient>
            ))}
          </defs>
          <CartesianGrid strokeDasharray="3 3" stroke="#1e3a5f" />
          <XAxis dataKey="t" tick={{ fill: T.muted, fontSize:10 }} tickLine={false} axisLine={false} />
          <YAxis tick={{ fill: T.muted, fontSize:10 }} tickLine={false} axisLine={false}
            label={{ value: yLabel, angle:-90, position:'insideLeft', fill: T.muted, fontSize:10 }} />
          <Tooltip contentStyle={{ background: T.surface, border:`1px solid ${T.border}`, borderRadius:8, fontSize:12 }}
            labelStyle={{ color: T.muted2 }} itemStyle={{ color: T.white }} />
          <Legend wrapperStyle={{ fontSize:11, color: T.muted2 }} />
          {lines.map(l => (
            <Area key={l.key} type="monotone" dataKey={l.key} name={l.name} stroke={l.color}
              fill={`url(#g_${l.key})`} strokeWidth={1.5} dot={false} activeDot={{ r:3 }} />
          ))}
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

function WindowBreakdownChart({ window }) {
  if (!window || !window.per_sample) return null;
  const data = window.per_sample.map(s => ({
    idx: s.sample_index,
    label: s.prediction?.label || 'unknown',
    confidence: s.prediction?.confidence || 0,
    voltage: s.sensors.voltage,
    current: s.sensors.current,
  }));

  return (
    <div style={{ background: T.panel, border: `1px solid ${T.border}`, borderRadius: 12, padding: '14px 16px' }}>
      <p style={{ fontSize:12, color: T.muted, marginBottom:8, textTransform:'uppercase', letterSpacing:'0.06em' }}>
        Per-Sample Breakdown — Last Window ({window.window_size} samples)
      </p>
      <ResponsiveContainer width="100%" height={140}>
        <BarChart data={data} margin={{ top:4, right:8, left:-20, bottom:0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#1e3a5f" />
          <XAxis dataKey="idx" tick={{ fill: T.muted, fontSize:10 }} tickLine={false} axisLine={false} />
          <YAxis tick={{ fill: T.muted, fontSize:10 }} tickLine={false} axisLine={false} />
          <Tooltip
            contentStyle={{ background: T.surface, border:`1px solid ${T.border}`, borderRadius:8, fontSize:12 }}
            formatter={(value, name, props) => [props.payload.label?.replace(/_/g,' '), 'Status']}
          />
          <Bar dataKey="confidence" radius={[3,3,0,0]}>
            {data.map((d, i) => {
              const s = sev(d.label);
              const c = SEVERITY_STYLES[s]?.badge || T.accent;
              return <Cell key={i} fill={c} />;
            })}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
      <p style={{ fontSize:11, color: T.muted, marginTop:6 }}>
        Bar height = model confidence. Colour = severity. A single off-coloured bar inside an
        otherwise-consistent window is a glitch the summary verdict already smooths over.
      </p>
    </div>
  );
}

function OnlineIndicator({ online }) {
  return (
    <div style={{ display:'flex', alignItems:'center', gap:8, padding:'6px 14px',
      background: online ? '#052e16' : '#2d0000', border: `1px solid ${online ? T.green : T.red}`,
      borderRadius: 20, fontSize: 12, fontWeight: 600, color: online ? '#4ade80' : '#f87171' }}>
      <span style={{ width:8, height:8, borderRadius:'50%', background: online ? T.green : T.red,
        boxShadow: online ? `0 0 8px ${T.green}` : `0 0 8px ${T.red}`,
        animation: online ? 'pulse 2s infinite' : 'none' }} />
      {online ? 'MOTOR ONLINE' : 'MOTOR OFFLINE'}
    </div>
  );
}

function PredictionPanel({ prediction, running, mode, windowSize }) {
  if (!prediction) return null;
  const { label, confidence, tte_hours, severity, condition, state } = prediction;
  const styles = SEVERITY_STYLES[severity] || SEVERITY_STYLES.info;

  const STATE_COPY = {
    no_contact:      { text: 'NO CONTACT — buzzer beeping once/10s',    color: T.yellow },
    partial_contact: { text: 'PARTIAL CONTACT — relay cycling on/off/10s', color: T.orange },
    critical:        { text: 'CRITICAL — buzzer continuous, relay trip-recheck cycle', color: T.red },
  };
  const stateInfo = STATE_COPY[state];

  return (
    <div style={{ background: styles.bg, border: `1.5px solid ${styles.border}`, borderRadius: 14,
      padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', flexWrap:'wrap', gap:8 }}>
        <span style={{ fontSize:11, color: T.muted, textTransform:'uppercase', letterSpacing:'0.07em' }}>
          AI PREDICTION {mode === 'window' ? `(${windowSize}-sample window)` : '(single reading)'}
        </span>
        <StatusBadge label={label} confidence={confidence} />
      </div>
      <div style={{ display:'flex', gap:24, flexWrap:'wrap' }}>
        <div>
          <p style={{ fontSize:11, color: T.muted, marginBottom:2 }}>STATUS</p>
          <p style={{ fontSize:22, fontWeight:800, color: styles.text }}>
            {LABEL_ICONS[label]} {label?.replace(/_/g,' ')}
          </p>
        </div>
        {tte_hours > 0 && (
          <div>
            <p style={{ fontSize:11, color: T.muted, marginBottom:2 }}>TIME TO EVENT</p>
            <p style={{ fontSize:22, fontWeight:800, color: styles.text, display:'flex', alignItems:'center', gap:6 }}>
              <Clock size={18} />{tte_hours.toFixed(1)} hrs
            </p>
          </div>
        )}
        <div>
          <p style={{ fontSize:11, color: T.muted, marginBottom:2 }}>CONFIDENCE</p>
          <p style={{ fontSize:22, fontWeight:800, color: styles.text }}>{confidence}%</p>
        </div>
      </div>
      <div style={{ background: 'rgba(0,0,0,0.25)', borderRadius: 8, padding: '8px 12px',
        fontSize: 13, color: styles.text, display:'flex', alignItems:'center', gap:8 }}>
        <TrendingDown size={14} style={{ flexShrink:0 }} />{condition}
      </div>
      {stateInfo && (
        <div style={{ background:'rgba(0,0,0,0.25)', border:`1px solid ${stateInfo.color}`, borderRadius:8,
          padding:'8px 12px', fontSize:12, fontWeight:600, color: stateInfo.color, display:'flex', alignItems:'center', gap:8 }}>
          <AlertTriangle size={14} style={{ flexShrink:0 }} />{stateInfo.text}
        </div>
      )}
      {running === false && (
        <div style={{ background:'rgba(220,38,38,0.12)', border:`1px solid ${T.red}`, borderRadius:8,
          padding:'8px 12px', fontSize:13, color:'#fca5a5', display:'flex', alignItems:'center', gap:8 }}>
          <Power size={14} />Motor relay is OPEN — motor is de-energised.
        </div>
      )}
      {running === null && (
        <div style={{ background:'rgba(100,116,139,0.15)', border:`1px solid ${T.muted}`, borderRadius:8,
          padding:'8px 12px', fontSize:13, color: T.muted2, display:'flex', alignItems:'center', gap:8 }}>
          <WifiOff size={14} />Relay state unknown — controller hasn't reported in.
        </div>
      )}
    </div>
  );
}

function HistoryTable({ history }) {
  const rows = [...history].reverse().slice(0, 12);
  const cellStyle = { padding: '7px 10px', fontSize: 12, color: T.muted2, borderBottom: `1px solid ${T.border}`, whiteSpace: 'nowrap' };
  const headStyle = { ...cellStyle, color: T.muted, fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.06em', fontWeight: 600 };

  return (
    <div style={{ background: T.panel, border: `1px solid ${T.border}`, borderRadius: 12, overflow: 'hidden' }}>
      <p style={{ padding:'12px 14px 8px', fontSize:12, color: T.muted, textTransform:'uppercase', letterSpacing:'0.06em' }}>
        Recent Readings
      </p>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width:'100%', borderCollapse:'collapse' }}>
          <thead><tr>{['Time','Mode','Temp','Hum','Volt','Curr','Vib','Status','TTE'].map(h => <th key={h} style={headStyle}>{h}</th>)}</tr></thead>
          <tbody>
            {rows.map((r, i) => {
              const isWindow = r.mode === 'window';
              const s = isWindow ? r.aggregated_sensors : r.sensors;
              const p = isWindow ? r.summary_prediction : r.prediction;
              const sv = sev(p?.label);
              const sc = SEVERITY_STYLES[sv] || SEVERITY_STYLES.info;
              return (
                <tr key={i} style={{ background: i%2===0 ? 'transparent' : 'rgba(255,255,255,0.02)' }}>
                  <td style={cellStyle}>{fmtTime(r.timestamp)}</td>
                  <td style={cellStyle}>{isWindow ? `win(${r.window_size})` : 'single'}</td>
                  <td style={cellStyle}>{s?.temperature?.toFixed(1)}°C</td>
                  <td style={cellStyle}>{s?.humidity?.toFixed(1)}%</td>
                  <td style={cellStyle}>
                    {isWindow && s?.voltage_min != null && s?.voltage_max != null
                      ? <>{s.voltage_min.toFixed(2)}–{s.voltage_max.toFixed(2)}V
                          {s.voltage_trend === 'declining' && <span style={{ color: T.red }}> ↓</span>}
                          {s.voltage_trend === 'rising' && <span style={{ color: T.green }}> ↑</span>}
                        </>
                      : `${s?.voltage?.toFixed(2)}V`}
                  </td>
                  <td style={cellStyle}>{s?.current?.toFixed(1)}mA</td>
                  <td style={cellStyle}>{s?.vibration}</td>
                  <td style={{ ...cellStyle, color: sc.text, fontWeight:600 }}>{p?.label?.replace(/_/g,' ')}</td>
                  <td style={cellStyle}>{p?.tte_hours > 0 ? `${p.tte_hours?.toFixed(1)}h` : '—'}</td>
                </tr>
              );
            })}
            {rows.length === 0 && <tr><td colSpan={9} style={{ ...cellStyle, textAlign:'center', padding:20 }}>No data yet</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── Main App ──────────────────────────────────────────────────────────────────
export default function App() {
  const [connected, setConnected]     = React.useState(false);
  const [motorOnline, setMotorOnline] = React.useState(false);
  // running is a tri-state: true | false | null (null = unknown/stale —
  // the backend hasn't heard from the device recently enough to know).
  const [running, setRunning]         = React.useState(true);
  const [isStale, setIsStale]         = React.useState(false);
  const [stopSource, setStopSource]   = React.useState(null);
  const [sensors, setSensors]         = React.useState(null);
  const sensorsRef = useRef(null);
  useEffect(() => { sensorsRef.current = sensors; }, [sensors]);
  const [prediction, setPrediction]   = React.useState(null);
  const [mode, setMode]               = React.useState('single');
  const [latestWindow, setLatestWindow] = React.useState(null);
  const [history, setHistory]         = React.useState([]);
  const [chartData, setChartData]     = React.useState([]);
  const [alerts, setAlerts]           = React.useState([]);
  const [lastUpdate, setLastUpdate]   = React.useState(null);
  const [windowSeconds, setWindowSeconds] = React.useState(10);
  const [togglePending, setTogglePending] = React.useState(false);
  const socketRef = useRef(null);

  useEffect(() => {
    const socket = io(BACKEND, {
      transports: ['websocket','polling'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });
    socketRef.current = socket;

    // Pulls a fresh snapshot from the REST API. Used as the single source
    // of re-sync logic so both the initial mount and every reconnect go
    // through the exact same path — no risk of one path being kept in sync
    // while the other silently drifts.
    const resync = async () => {
      try {
        const r = await fetch(`${BACKEND}/api/status`);
        const d = await r.json();
        const stale = d.is_stale ?? false;
        setMotorOnline(d.online ?? false);
        setRunning('motor_running' in d ? d.motor_running : true);
        setIsStale(stale);
        setStopSource(d.stop_source ?? null);
        if (d.window_seconds) setWindowSeconds(d.window_seconds);
        if (stale) {
          // No fresh telemetry is coming in — don't keep showing the last
          // reading as if it were still live.
          setSensors(null);
          setPrediction(null);
        } else {
          if (d.latest) handleSingleUpdate(d.latest);
          if (d.latest_window) handleWindowUpdate(d.latest_window);
        }
      } catch (e) {
        console.error('resync failed', e);
      }
    };

    socket.on('connect', () => { setConnected(true); resync(); });
    // Fires specifically on a successful RECONNECTION (not the first connect).
    // This is the event that was previously unhandled: the WebSocket can die
    // silently (tab backgrounded, brief WiFi drop, mobile browser throttling
    // its timers) and come back without the page ever reloading — without
    // this listener, the transport would be alive again but the UI would
    // keep showing whatever it had at the moment the connection died.
    socket.io.on('reconnect', () => { setConnected(true); resync(); });
    socket.on('disconnect', () => { setConnected(false); setIsStale(true); setSensors(null); setPrediction(null); });

    socket.on('motor_status', (data) => {
      const stale = data.is_stale ?? false;
      setMotorOnline(data.online ?? false);
      // IMPORTANT: distinguish "field not sent" (undefined, default to true
      // for backward-compat) from "field explicitly null" (the backend is
      // telling us it genuinely doesn't know — the device has gone stale).
      // The `??` operator treats both the same way, which previously masked
      // the unknown state and silently showed "running" even when the
      // motor had been unreachable for a while.
      setRunning('motor_running' in data ? data.motor_running : true);
      setIsStale(stale);
      setStopSource(data.stop_source ?? null);
      if (data.window_seconds) setWindowSeconds(data.window_seconds);
      if (stale) {
        // Device has gone quiet — reset the live readings rather than
        // leaving the last numbers on screen looking like they're current.
        setSensors(null);
        setPrediction(null);
      } else {
        if (data.latest) handleSingleUpdate(data.latest);
        if (data.latest_window) handleWindowUpdate(data.latest_window);
      }
    });

    socket.on('sensor_update', handleSingleUpdate);
    socket.on('window_update', handleWindowUpdate);

    socket.on('live_reading', (data) => {
      setSensors(prev => prev ? { ...prev, voltage: data.voltage, current: data.current, vibration: data.vibration } : prev);
      // Only chart it if we already have a baseline reading (i.e. the
      // device is known online) — otherwise a stray ping right as the
      // device reconnects could draw a point before the rest of the UI
      // has caught up.
      if (sensorsRef.current) {
        pushChartPoint(data.timestamp, {
          voltage: data.voltage, current: data.current,
          temperature: sensorsRef.current.temperature, vibration: data.vibration,
        });
      }
    });
    socket.on('config_update', (d) => { if (d.window_seconds) setWindowSeconds(d.window_seconds); });
    socket.on('alert', (alert) => setAlerts(prev => [...prev.slice(-9), alert]));

    // Fallback poll — independent of the WebSocket entirely. Even if the
    // socket is in some degraded state the client itself hasn't detected
    // (e.g. believes it's connected but the server already timed it out),
    // this guarantees the dashboard self-corrects within a few seconds
    // without requiring a manual reload.
    const pollId = setInterval(resync, 4000);

    return () => {
      clearInterval(pollId);
      socket.disconnect();
    };
  }, []); // eslint-disable-line

  const pushChartPoint = (ts, s) => {
    const t = fmtTime(ts);
    setChartData(prev => [...prev.slice(-(MAX_HISTORY-1)), {
      t, Voltage: s.voltage, Current: +(s.current/100).toFixed(2),
      Temperature: s.temperature, Vibration: +(s.vibration/100).toFixed(0),
    }]);
  };

  const handleSingleUpdate = useCallback((payload) => {
    const s = payload.sensors || {};
    const p = payload.prediction || {};
    const m = payload.motor || {};
    setSensors(s); setPrediction(p); setMode('single');
    setMotorOnline(true); setIsStale(false);
    setRunning(m.running ?? true); setStopSource(m.stop_source ?? null);
    setLastUpdate(payload.timestamp);
    pushChartPoint(payload.timestamp, s);
    setHistory(prev => [...prev.slice(-(MAX_HISTORY-1)), payload]);
  }, []);

  const handleWindowUpdate = useCallback((payload) => {
    const s = payload.aggregated_sensors || {};
    const p = payload.summary_prediction || {};
    const m = payload.motor || {};
    setSensors(s); setPrediction(p); setMode('window'); setLatestWindow(payload);
    setMotorOnline(true); setIsStale(false);
    setRunning(m.running ?? true); setStopSource(m.stop_source ?? null);
    setLastUpdate(payload.timestamp);
    pushChartPoint(payload.timestamp, s);
    setHistory(prev => [...prev.slice(-(MAX_HISTORY-1)), payload]);
  }, []);

  const handleToggle = async (wantRunning) => {
    setTogglePending(true);
    try {
      const r = await fetch(`${BACKEND}/api/motor/toggle`, {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ running: wantRunning }),
      });
      await r.json();
      // Don't optimistically set `running` here — wait for the ESP32's next
      // report (sensor_update/window_update) so the dashboard always reflects
      // the controller's actual relay state, avoiding any conflict.
    } catch(e) { console.error(e); }
    finally { setTimeout(() => setTogglePending(false), 1500); }
  };

  const handleConfigUpdate = async (seconds) => {
    try {
      const r = await fetch(`${BACKEND}/api/config`, {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ window_seconds: seconds }),
      });
      const d = await r.json();
      if (d.ok) setWindowSeconds(d.window_seconds);
    } catch(e) { console.error(e); }
  };

  const dismissAlert = () => setAlerts(prev => prev.slice(0,-1));

  return (
    <div style={{ minHeight:'100vh', background: T.bg, color: T.white }}>
      <style>{`
        @keyframes pulse { 0%,100% { opacity:1; } 50% { opacity:0.4; } }
        * { box-sizing:border-box; }
        ::-webkit-scrollbar { width:6px; height:6px; }
        ::-webkit-scrollbar-track { background: ${T.surface}; }
        ::-webkit-scrollbar-thumb { background: ${T.border}; border-radius:3px; }
        input[type=number]::-webkit-inner-spin-button { opacity: 1; }
      `}</style>

      <header style={{ background: T.surface, borderBottom: `1px solid ${T.border}`, padding: '0 24px',
        height: 60, display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        position: 'sticky', top: 0, zIndex: 100, backdropFilter: 'blur(8px)' }}>
        <div style={{ display:'flex', alignItems:'center', gap:12 }}>
          <Activity size={22} color={T.accent} />
          <span style={{ fontSize:17, fontWeight:700, color: T.white }}>Motor Health Monitor</span>
          <span style={{ fontSize:11, padding:'2px 8px', background:'rgba(56,189,248,0.12)', color: T.accent,
            borderRadius:6, border:`1px solid rgba(56,189,248,0.2)` }}>LIVE</span>
        </div>
        <div style={{ display:'flex', alignItems:'center', gap:12 }}>
          <div style={{ display:'flex', alignItems:'center', gap:6, fontSize:12, color: connected ? T.green : T.red }}>
            {connected ? <CheckCircle size={14} /> : <WifiOff size={14} />}
            {connected ? 'Backend connected' : 'Backend offline'}
          </div>
          <OnlineIndicator online={motorOnline} />
        </div>
      </header>

      <main style={{ padding:'20px 24px', maxWidth:1400, margin:'0 auto' }}>
        <AlertBanner alerts={alerts} onDismiss={dismissAlert} />

        <div style={{ display:'grid', gridTemplateColumns:'1fr auto', gap:16, marginBottom:16, alignItems:'start' }}>
          <PredictionPanel prediction={prediction} running={running} mode={mode}
            windowSize={latestWindow?.window_size} />
          <div style={{ background: T.panel, border: `1px solid ${T.border}`, borderRadius: 14,
            padding: '18px 20px', display:'flex', flexDirection:'column', gap:14, minWidth: 280 }}>
            <p style={{ fontSize:11, color: T.muted, textTransform:'uppercase', letterSpacing:'0.07em' }}>Motor Control</p>
            <MotorToggle running={running} stopSource={stopSource} onToggle={handleToggle} pending={togglePending} isStale={isStale} />
            <div style={{ borderTop:`1px solid ${T.border}`, paddingTop:12 }}>
              <WindowConfigPanel windowSeconds={windowSeconds} onUpdate={handleConfigUpdate} />
            </div>
            {lastUpdate && <p style={{ fontSize:11, color: T.muted }}>Last update: {fmtTime(lastUpdate)}</p>}
          </div>
        </div>

        <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit,minmax(160px,1fr))', gap:12, marginBottom:16 }}>
          <SensorCard icon={Thermometer} label="Temperature" value={sensors?.temperature?.toFixed(1)} unit="°C"
            color={sensors?.temperature > 50 ? T.red : sensors?.temperature > 40 ? T.orange : T.accent} />
          <SensorCard icon={Droplets} label="Humidity" value={sensors?.humidity?.toFixed(1)} unit="%" color={T.accent} />
          <SensorCard icon={Zap} label="Voltage" value={sensors?.voltage?.toFixed(2)} unit="V"
            color={sensors?.voltage > 26 ? T.red : sensors?.voltage < 5 ? T.red : sensors?.voltage < 10.5 ? T.yellow : T.green}
            sub={sensors?.voltage > 26 ? '⚠ Overvoltage (>24V rating)' : sensors?.voltage < 5 ? '⚠ Undervoltage' : 'Within rating'} />
          <SensorCard icon={Activity} label="Current" value={sensors?.current?.toFixed(1)} unit="mA"
            color={sensors?.current > 2000 ? T.red : sensors?.current > 1500 ? T.orange : sensors?.current < 700 ? T.yellow : T.white}
            sub={sensors?.current > 2000 ? '⚠ Overcurrent (>2A)' : sensors?.current < 700 && sensors?.current > 0 ? 'Low draw' : ''} />
          <SensorCard icon={Radio} label="Vibration" value={sensors?.vibration} unit="/4095"
            color={sensors?.vibration === 4095 ? T.green : sensors?.vibration > 3000 ? T.yellow : T.white}
            sub={sensors?.vibration === 4095 ? 'ADC saturated — running' : ''} />
        </div>

        <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:12, marginBottom:16 }}>
          <ChartPanel title="Voltage & Current (Current ÷100)" data={chartData}
            lines={[{ key:'Voltage', name:'Voltage (V)', color: T.green }, { key:'Current', name:'Current (/100 mA)', color: T.orange }]}
            yLabel="V / A" />
          <ChartPanel title="Temperature & Vibration (Vib ÷100)" data={chartData}
            lines={[{ key:'Temperature', name:'Temp (°C)', color: T.accent }, { key:'Vibration', name:'Vibration (/100)', color: T.yellow }]}
            yLabel="°C / ADC" />
        </div>

        {mode === 'window' && latestWindow && (
          <div style={{ marginBottom:16 }}>
            <WindowBreakdownChart window={latestWindow} />
          </div>
        )}

        <HistoryTable history={history} />

        <div style={{ marginTop: 20, padding:'12px 0', borderTop:`1px solid ${T.border}`,
          display:'flex', justifyContent:'space-between', alignItems:'center', fontSize:11, color: T.muted }}>
          <span>DC Motor Health Monitor — AI-Powered Predictive Maintenance</span>
          <span>{new Date().toLocaleDateString()} · Socket: {connected ? '🟢 Connected' : '🔴 Disconnected'}</span>
        </div>
      </main>
    </div>
  );
}
