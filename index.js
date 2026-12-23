"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

// Doimus adaptive lighting — the reference ORCHESTRATOR plugin.
//
// An orchestrator is a plugin that owns no hardware. It reads the devices
// other plugins expose, runs an algorithm over them, and commands them back
// through the hub. This one shifts every light on the hub along a circadian
// curve: bright and cool through the day, warm and dim after sunset, with a
// manual-override pause so a lamp a human touched is left alone for a while.

const STATUS_ID = "adaptive-lighting";

// Altitude band over which the full curve runs: night floor at sunset (0°,
// the same crossing the hub's sunset automations and is_daytime use), day
// ceiling above MAX_ALT, smooth transition between. Waiting for -4° left
// lights too cool for ~30 minutes after a winter sunset.
const MIN_ALT = 0;
const MAX_ALT = 10;

// Tolerance, in percent and kelvin, under which a change is invisible — one
// pair for both jobs: the deadband that saves a radio command, and the echo
// test that decides whether a value arriving from the hub is ours or a
// human's.
const TOL = { brightness: 2, color_temp: 30 };
const lights = (n) => `${n} light${n === 1 ? "" : "s"}`;

// A command is not an observation. The owning plugin echoes the bulb's real
// value later; until then the requested value is kept pending, not written
// into the mirror. A rejected command therefore cannot masquerade as a human
// touching the light.
const MAX_COMMAND_ATTEMPTS = 3;
// Floor for the retry cadence (the effective delay is twice the tick interval).
const MIN_CONFIRM_MS = 30000;
const NOON_MINUTES = 12 * 60;

let active = null;
let log = null;

// ── Sun position ─────────────────────────────────────────────────────────────
// NOAA low-accuracy solar altitude, in degrees, from the date, latitude and
// longitude (clean-room; the same public equations the hub's Go core uses).

const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;

function sunPosition(date, latDeg, lonDeg) {
  const jd = date.getTime() / 86400000 + 2440587.5;
  const n = jd - 2451545.0;
  const meanLong = (280.46 + 0.9856474 * n) % 360;
  const meanAnom = toRad((357.528 + 0.9856003 * n) % 360);
  const eclipticLong = toRad(
    meanLong + 1.915 * Math.sin(meanAnom) + 0.02 * Math.sin(2 * meanAnom),
  );
  const obliquity = toRad(23.439 - 0.0000004 * n);
  const decl = Math.asin(Math.sin(obliquity) * Math.sin(eclipticLong));
  const ra = Math.atan2(
    Math.cos(obliquity) * Math.sin(eclipticLong),
    Math.cos(eclipticLong),
  );
  const gmst = toRad(
    (100.46 + 0.98564736629 * n + 360 * (jd - 2451545.0 - 0.5)) % 360,
  );
  const ha = gmst + toRad(lonDeg) - ra;
  const phi = toRad(latDeg);
  const alt = Math.asin(
    Math.sin(phi) * Math.sin(decl) +
      Math.cos(phi) * Math.cos(decl) * Math.cos(ha),
  );
  return toDeg(alt);
}

// Test seam: replace the sun altitude. Never called by the hub.
let sunAltitude = sunPosition;
function __setSun(fn) {
  sunAltitude = fn || sunPosition;
}

// ── The curve ────────────────────────────────────────────────────────────────

const clamp01 = (t) => Math.min(1, Math.max(0, t));
const smoothstep = (t) => t * t * (3 - 2 * t);

// Day: ceiling (brightest, coolest). Night: floor (dimmest, warmest).
// Between: smoothstep, so twilight is a slope rather than a knee. Both
// ceilings are configurable — a sunny 10 AM rarely wants full blast.
function curveFor(altitude, cfg) {
  const t = smoothstep(clamp01((altitude - MIN_ALT) / (MAX_ALT - MIN_ALT)));
  return {
    color_temp: Math.round(cfg.minKelvin + (cfg.maxKelvin - cfg.minKelvin) * t),
    brightness: Math.round(cfg.minBrightness + (cfg.maxBrightness - cfg.minBrightness) * t),
  };
}

// A bedtime step is a deeper dim that starts at a wall-clock time and lasts
// through the night. The hub runs in UTC in many installs, so the timezone is
// an explicit config value next to the bedtime itself.
function localMinutes(now, timezone) {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(now);
    const hour = Number(parts.find((p) => p.type === "hour").value);
    const minute = Number(parts.find((p) => p.type === "minute").value);
    return hour * 60 + minute;
  } catch {
    return null; // an invalid timezone disables the bedtime step, loudly
  }
}

function preSleepActive(now, cfg, altitude) {
  if (cfg.bedtimeMinutes == null || altitude > MIN_ALT) return false;
  const minutes = localMinutes(now, cfg.timezone);
  if (minutes == null) return false;
  // Before noon the previous evening's window is still in force.
  return minutes >= cfg.bedtimeMinutes || minutes < NOON_MINUTES;
}

function targetFor(now, cfg, altitude) {
  const target = curveFor(altitude, cfg);
  target.pre_sleep = preSleepActive(now, cfg, altitude);
  if (target.pre_sleep) target.brightness = cfg.bedtimeBrightness;
  return target;
}

// Next local sunrise, used by a manual override so a hand-adjusted lamp is
// left alone for the whole night instead of being reclaimed after 30 minutes.
// In daylight there is no "rest of the night" to protect: the pause runs to
// sunset instead, so a noon adjustment is not frozen through the next day.
function nextSunrise(now, cfg) {
  const step = 10 * 60 * 1000;
  const start = now.getTime();
  const altitudeAt = (at) => sunAltitude(new Date(at), cfg.latitude, cfg.longitude);
  let previous = altitudeAt(start);
  if (previous >= 0) {
    for (let at = start + step; at <= start + 24 * 60 * 60 * 1000; at += step) {
      if (altitudeAt(at) < 0) return at;
    }
    return start + 12 * 60 * 60 * 1000; // polar day: no sunset today
  }
  for (let at = start + step; at <= start + 24 * 60 * 60 * 1000; at += step) {
    const altitude = altitudeAt(at);
    if (previous < 0 && altitude >= 0) {
      let low = at - step;
      let high = at;
      for (let i = 0; i < 8; i += 1) {
        const middle = (low + high) / 2;
        if (altitudeAt(middle) < 0) low = middle;
        else high = middle;
      }
      return Math.round(high);
    }
    previous = altitude;
  }
  return start + 12 * 60 * 60 * 1000; // polar night: no sunrise in 24 h
}

// ── Override persistence ─────────────────────────────────────────────────────
// The plugin runtime has no storage API, but the orchestrator contract allows
// a state file in the hub's data directory. Manual pauses and the master
// switch live here: a restart must not quietly resume adapting a lamp someone
// just adjusted, nor switch adaptation back on after it was turned off.

function pauseFile() {
  const dir = process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
  return path.join(dir, "doimus-adaptive-lighting.json");
}

function loadState() {
  const pauses = Object.create(null);
  let enabled = true;
  let expired = false;
  try {
    const raw = JSON.parse(fs.readFileSync(pauseFile(), "utf8"));
    const now = Date.now();
    for (const [id, until] of Object.entries(raw && raw.pauses ? raw.pauses : {})) {
      if (Number.isFinite(until) && until > now) pauses[id] = until;
      else expired = true;
    }
    if (typeof raw.enabled === "boolean") enabled = raw.enabled;
  } catch {
    // No file yet, or a partial write — start enabled with no pauses.
  }
  return { pauses, enabled, expired };
}

function saveState(state) {
  const file = pauseFile();
  const tmp = `${file}.tmp`;
  try {
    fs.writeFileSync(
      tmp,
      JSON.stringify({ pauses: state.pauses, enabled: state.enabled }),
      { mode: 0o600 },
    );
    fs.renameSync(tmp, file);
  } catch (err) {
    log("warn", `Could not save adaptive lighting state: ${err.message}`);
  }
}

// ── Device mirror ────────────────────────────────────────────────────────────
// The snapshot seeds it; device_event keeps it live. lastIssued is the whole
// trick: an incoming value that matches it is our own echo; one that doesn't
// is a human, and the human wins until the pause expires.

function noteMirror(state, id) {
  if (!state.mirror[id]) {
    state.mirror[id] = {
      id,
      name: "",
      type: "",
      room: "",
      pluginId: "",
      capabilities: [],
      values: {},
      lastIssued: {},
      pending: {},
      stuck: {},
      pausedUntil: state.pauses[id] || 0,
    };
  }
  return state.mirror[id];
}

function isAdaptable(entry, cfg) {
  if (entry.type !== "light") return false;
  if (!entry.values.on) return false; // never wake a light that is off
  if (entry.values.online === false) return false; // unreachable: retrying just logs failures
  if (cfg.rooms.length > 0 && !cfg.rooms.includes(entry.room)) return false;
  return true;
}

// The hub silently drops commands for keys outside a device's capabilities,
// so each light is adapted to only what it declares.
function adaptKeysFor(entry) {
  return Object.keys(TOL).filter((k) => entry.capabilities.includes(k));
}

// ── Evaluation ───────────────────────────────────────────────────────────────

// A human took manual control of one light: pause adaptation until sunrise
// (or the fixed grace period), persist the deadline, and drop any in-flight
// command so the paused light is not retried. Shared by immediate event
// detection and by the retry path that yields to a value the device settled on.
function applyManualPause(state, entry, key, value) {
  const now = state.now();
  entry.lastIssued[key] = value;
  delete entry.stuck[key];
  entry.pending = {};
  const untilSunrise = state.cfg.overrideUntilSunrise;
  entry.pausedUntil = untilSunrise
    ? nextSunrise(now, state.cfg)
    : now.getTime() + state.cfg.overrideMinutes * 60000;
  state.pauses[entry.id] = entry.pausedUntil;
  saveState(state);
  log("debug", `${entry.name || entry.id}: manual ${key} change, pausing ${untilSunrise ? "until sunrise" : `${state.cfg.overrideMinutes} min`}`);
}

function evaluate(state) {
  const now = state.now();
  const nowMs = now.getTime();
  const altitude = sunAltitude(now, state.cfg.latitude, state.cfg.longitude);
  const target = targetFor(now, state.cfg, altitude);
  const confirmMs = Math.max(MIN_CONFIRM_MS, 2 * state.cfg.intervalMs);

  let onLights = 0;
  let eligible = 0;
  let adapting = 0;
  const unresponsive = new Set();
  if (state.enabled) {
    for (const entry of Object.values(state.mirror)) {
      if (!isAdaptable(entry, state.cfg)) continue;
      onLights++;
      if (entry.pausedUntil > nowMs) continue;
      if (entry.pausedUntil) {
        // The deadline passed: drop the stale pause from memory and disk.
        entry.pausedUntil = 0;
        delete state.pauses[entry.id];
        saveState(state);
      }
      eligible++;
      let commanded = false;
      for (const key of adaptKeysFor(entry)) {
        const wanted = target[key];
        const have = entry.values[key];
        const pending = entry.pending[key];

        if (entry.stuck[key] != null) {
          if (Math.abs(entry.stuck[key] - wanted) <= TOL[key]) {
            unresponsive.add(entry.id);
            continue;
          }
          delete entry.stuck[key]; // the curve moved — the light gets another try
        }

        if (pending) {
          if (nowMs - pending.at < confirmMs) continue;

          // The confirm window elapsed without the device reaching our
          // target. If it left the value the write started from and settled
          // somewhere else, a person most likely took over (or the bulb
          // stopped at its own limit): yield to that value and begin the
          // override pause instead of re-issuing our target, which would
          // roll the manual change straight back. A device that never moved
          // at all stays on the refusal/retry path below.
          const baseline = pending.from;
          const movedOffBaseline =
            have != null &&
            baseline != null &&
            Math.abs(have - baseline) > TOL[key];
          if (movedOffBaseline) {
            applyManualPause(state, entry, key, have);
            eligible -= 1; // the light is now paused, not eligible/on-target
            break;
          }

          if (pending.attempts < MAX_COMMAND_ATTEMPTS) {
            // Issue first, bump after: a rejected write keeps the old pending
            // entry, so it is retried later instead of counting an attempt.
            state.api.setDeviceValue(entry.id, key, wanted);
            pending.value = wanted;
            pending.at = nowMs;
            pending.attempts += 1;
            commanded = true;
            continue;
          }
          log("warn", `${entry.name || entry.id}: ${key} not applied by the device after ${pending.attempts} attempts — wanted ${pending.value}, device reports ${have}`);
          delete entry.pending[key];
          entry.stuck[key] = pending.value;
          unresponsive.add(entry.id);
          continue;
        }

        if (have != null && Math.abs(have - wanted) <= TOL[key]) continue;

        // Record before issuing so an echo racing the command is recognised,
        // but roll back if the hub rejects the write: a pending entry for a
        // command that never left would block the light until it expires.
        const priorIssued = entry.lastIssued[key];
        entry.pending[key] = { value: wanted, at: nowMs, attempts: 1, from: have };
        entry.lastIssued[key] = wanted;
        try {
          state.api.setDeviceValue(entry.id, key, wanted);
        } catch (err) {
          delete entry.pending[key];
          if (priorIssued === undefined) delete entry.lastIssued[key];
          else entry.lastIssued[key] = priorIssued;
          throw err;
        }
        commanded = true;
      }
      if (commanded) adapting++;
    }
  }

  // A light that turned off or was removed keeps its entry, so only the ones
  // still on and still adapt-able are blamed on the card.
  const stillUnresponsive = [...unresponsive].filter((id) => {
    const entry = state.mirror[id];
    return entry && isAdaptable(entry, state.cfg);
  }).length;
  const cardState = {
    on: state.enabled,
    color_temp: target.color_temp,
    brightness: target.brightness,
    lights_adapting: adapting,
    lights_unresponsive: stillUnresponsive,
    pre_sleep: target.pre_sleep,
    sun_altitude: Math.round(altitude * 10) / 10,
  };
  // Skip an unchanged write: the target moves with the sun, not with the tick.
  const cardKey = JSON.stringify(cardState);
  if (cardKey !== state.cardKey) {
    state.cardKey = cardKey;
    state.api.updateDeviceState(STATUS_ID, cardState);
  }

  // The plain-language sentence shown on the dashboard card. A light that
  // refuses a command is not "on target" — the old optimistic mirror used to
  // claim exactly that while the bulb sat unchanged.
  const subtitle = !state.enabled
    ? "Paused"
    : stillUnresponsive > 0
      ? `Following the sun — ${lights(stillUnresponsive)} not responding`
      : target.pre_sleep
        ? `Pre-sleep dimming — ${adapting > 0 ? `adjusting ${lights(adapting)}` : `holding ${target.brightness}% until sunrise`}`
        : adapting > 0
          ? `Following the sun — adapting ${lights(adapting)}`
          : eligible > 0
            ? "Following the sun — lights are on target"
            : onLights > 0
              ? `Following the sun — ${lights(onLights)} paused after a manual change`
              : "Following the sun — no lights are on";
  if (subtitle !== state.subtitle) {
    state.subtitle = subtitle;
    state.api.registerDevice({
      id: STATUS_ID,
      name: "Adaptive Lighting",
      type: "sensor",
      capabilities: ["on"],
      state: cardState,
      metadata: { virtual: true, kind: "intelligence", icon: "light", subtitle },
    });
  }
}

// ── Event handling ───────────────────────────────────────────────────────────

function primeMirror(state, devices) {
  // The snapshot is the whole device graph, so it replaces the mirror: a
  // device that was removed or disabled on the hub must stop being counted
  // (an upsert-only mirror keeps its last "on" state forever). Pending
  // commands and pause deadlines are per-id and carried over.
  const kept = state.mirror;
  state.mirror = {};
  for (const d of devices) {
    if (d.id === STATUS_ID) continue;
    const entry = noteMirror(state, d.id);
    entry.name = d.name || "";
    entry.type = d.type || "";
    entry.room = d.room || "";
    entry.pluginId = d.plugin_id || "";
    entry.capabilities = d.capabilities || [];
    entry.values = d.state || {};
    const old = kept[d.id];
    if (old) {
      entry.pending = old.pending;
      entry.stuck = old.stuck;
      entry.lastIssued = old.lastIssued;
      entry.pausedUntil = old.pausedUntil;
    }
  }
  log("info", `Mirrored ${Object.keys(state.mirror).length} devices from the hub snapshot`);
  evaluate(state);
}

// A reported value is converging when it moved from the previous reading
// toward the target and is now closer to it: a bulb ramping (or slightly
// overshooting) rather than a human setting something else.
function converging(prev, next, target) {
  if (prev == null || next === prev) return false;
  if (Math.abs(next - target) >= Math.abs(prev - target)) return false;
  return (next - prev) * (target - prev) > 0;
}

function handleEvent(state, ev) {
  // Our own status card echoes its brightness/target values back to every
  // subscriber. They are the curve, not a human touching a light — treating
  // them as an override only produces false pause logs on every restart.
  if (!ev || !ev.deviceId || ev.deviceId === STATUS_ID) return;
  const entry = noteMirror(state, ev.deviceId);
  // The hub mirrors our own cross-plugin write and broadcasts it back to us.
  // Only the device's owning plugin can tell us what the hardware did. A
  // hub-originated write (app/REST, automation, AI, MCP) is the exception: the
  // hub itself is the authority that a human-facing path just commanded this
  // value, so honour it immediately instead of waiting for the owner's echo.
  if (
    ev.sourcePluginId &&
    ev.sourcePluginId !== "hub" &&
    entry.pluginId &&
    ev.sourcePluginId !== entry.pluginId
  ) return;
  if (ev.name !== undefined) entry.name = ev.name;
  if (ev.type) entry.type = ev.type;
  if (ev.capabilities && ev.capabilities.length) entry.capabilities = ev.capabilities;

  const prev = entry.values;
  const next = ev.state || {};
  entry.values = { ...prev, ...next };

  for (const key of Object.keys(TOL)) {
    if (!(key in next)) continue;
    const pending = entry.pending[key];
    if (pending) {
      if (Math.abs(next[key] - pending.value) <= TOL[key]) {
        delete entry.pending[key];
        delete entry.stuck[key];
        entry.lastIssued[key] = next[key];
        continue;
      }
      // Same value as before our write: the device refused or ignored it.
      // A value that is still moving toward what we asked (a bulb ramping to
      // the target) is progress, not a human. Anything else is a human
      // touching the lamp, even mid-command.
      if (
        prev[key] == null ||
        Math.abs(next[key] - prev[key]) <= TOL[key] ||
        converging(prev[key], next[key], pending.value)
      ) {
        if (!pending.warned) {
          pending.warned = true;
          log("debug", `${entry.name || entry.id}: ${key} command not reflected by the device (wanted ${pending.value}, reports ${next[key]})`);
        }
        continue;
      }
      delete entry.pending[key];
    }
    const issued = entry.lastIssued[key];
    if (issued != null && Math.abs(next[key] - issued) <= TOL[key]) continue;
    if (prev[key] !== undefined && prev[key] !== next[key]) {
      applyManualPause(state, entry, key, next[key]);
    }
  }

  // A lamp flicked on at 23:00 should be warm, not daylight-white: re-evaluate
  // so the new light adopts the current curve immediately. (The whole pass is
  // cheap — the deadband keeps every other light silent.) A power cycle also
  // clears a "not responding" verdict: the bulb deserves a fresh attempt.
  if (prev.on === false && next.on === true) {
    entry.pending = {};
    entry.stuck = {};
    if (state.enabled) evaluate(state);
  }
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

function readConfig(raw) {
  // Empty is unset, not zero: "" coerces through Number() to 0, which would
  // silently place the home on the equator instead of failing the check.
  const num = (v, dflt) =>
    v === "" || v === undefined || v === null || !Number.isFinite(Number(v))
      ? dflt
      : Number(v);
  const bool = (v, dflt) =>
    v === "" || v === undefined || v === null
      ? dflt
      : v === true || v === "true" || v === 1 || v === "1";
  const text = (v, dflt) => (v === undefined || v === null ? dflt : String(v).trim());
  const bedtime = /^(\d{1,2}):(\d{2})$/.exec(text(raw.bedtime, ""));
  const bedtimeMinutes = bedtime &&
    Number(bedtime[1]) >= 0 && Number(bedtime[1]) < 24 &&
    Number(bedtime[2]) >= 0 && Number(bedtime[2]) < 60
    ? Number(bedtime[1]) * 60 + Number(bedtime[2])
    : null;
  // Position resolution: explicit per-plugin override wins, otherwise the
  // hub injects hub_latitude/hub_longitude into every plugin's runtime
  // config at start (see plugin manager startPlugin). No per-plugin
  // location setup needed — set it once in the hub's weather screen.
  const minKelvin = num(raw.min_kelvin, 2700);
  let maxKelvin = num(raw.max_kelvin, 5000);
  const minBrightness = num(raw.min_brightness, 20);
  let maxBrightness = num(raw.max_brightness, 100);
  // An inverted pair would silently produce a backwards curve (cool at night),
  // so the "day" value is lifted to the "night" one and the fix is logged.
  if (maxKelvin < minKelvin) {
    log("warn", `Midday colour ${maxKelvin} K is below evening colour ${minKelvin} K — using ${minKelvin} K for both.`);
    maxKelvin = minKelvin;
  }
  if (maxBrightness < minBrightness) {
    log("warn", `Daytime brightness ${maxBrightness}% is below night brightness ${minBrightness}% — using ${minBrightness}% for both.`);
    maxBrightness = minBrightness;
  }
  return {
    latitude: num(raw.latitude, num(raw.hub_latitude, NaN)),
    longitude: num(raw.longitude, num(raw.hub_longitude, NaN)),
    minKelvin,
    maxKelvin,
    minBrightness,
    maxBrightness,
    intervalMs: Math.max(10, num(raw.interval_seconds, 60)) * 1000,
    overrideMinutes: num(raw.override_minutes, 30),
    overrideUntilSunrise: bool(raw.override_until_sunrise, true),
    bedtimeMinutes,
    bedtimeBrightness: num(raw.bedtime_brightness, 15),
    timezone: text(raw.timezone, "") || Intl.DateTimeFormat().resolvedOptions().timeZone,
    rooms: String(raw.rooms || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

const disposers = [];
const disposeAll = () => {
  while (disposers.length) disposers.pop()();
};

function start(config, api) {
  log = (level, msg) => api.log(level, `[Adaptive Lighting] ${msg}`);
  const cfg = readConfig(config);
  const saved = loadState();

  active = {
    api,
    cfg,
    mirror: {},
    pauses: saved.pauses,
    enabled: saved.enabled,
    cardKey: null,
    timer: null,
    stopped: false,
    now: () => new Date(), // test seam
  };
  if (saved.expired) saveState(active); // drop pauses that already ran out

  const located = Number.isFinite(cfg.latitude) && Number.isFinite(cfg.longitude);
  // The status card: a virtual sensor (no hardware), publishing the values
  // automations can trigger on. Its `on` capability is the app's master
  // switch — commands to a plugin-owned device route back to our onCommand.
  // Without a location nothing is evaluated, so the card must not claim the
  // switch is working.
  api.registerDevice({
    id: STATUS_ID,
    name: "Adaptive Lighting",
    type: "sensor",
    capabilities: ["on"],
    state: { on: located && saved.enabled, color_temp: cfg.maxKelvin, brightness: cfg.maxBrightness, sun_altitude: 0, lights_adapting: 0, lights_unresponsive: 0, pre_sleep: false },
    metadata: { virtual: true, kind: "intelligence", icon: "light", subtitle: located ? undefined : "No location set" },
  });

  disposers.push(
    api.onCommand(async (id, key, value) => {
      if (id !== STATUS_ID || key !== "on") return;
      active.enabled = Boolean(value);
      saveState(active);
      evaluate(active); // writes the switch state, the count and the subtitle
      if (!active.enabled) log("info", "Adaptation paused from the app");
    }),
  );
  disposers.push(
    api.onAction(async (action) => {
      if (action === "testConfig") {
        if (!active) return { ok: false, message: "Plugin is not running." };
        const cfg = active.cfg;
        if (!Number.isFinite(cfg.latitude) || !Number.isFinite(cfg.longitude)) {
          return { ok: false, message: "Hub location is not set — set it once in Settings → Weather, or override it in this plugin's config." };
        }
        const now = new Date();
        const alt = sunAltitude(now, cfg.latitude, cfg.longitude);
        const t = targetFor(now, cfg, alt);
        return {
          ok: true,
          message: `Sun ${alt.toFixed(1)}° — now aiming ${t.color_temp} K at ${t.brightness}%${t.pre_sleep ? " (pre-sleep dimming)" : ""}.`,
        };
      }
      throw new Error(`unknown action: ${action}`);
    }),
  );

  if (!located) {
    log("error", "Missing location: set the hub's position once in Settings → Weather, or override it in this plugin's config.");
    return;
  }
  if (cfg.bedtimeMinutes != null && localMinutes(new Date(), cfg.timezone) == null) {
    log("warn", `Bedtime is set but the timezone "${cfg.timezone}" is not valid — pre-sleep dimming is disabled.`);
  }

  disposers.push(
    api.onDeviceEvent((ev) => {
      if (active) handleEvent(active, ev);
    }),
  );
  disposers.push(
    api.onDeviceSnapshot((devices) => {
      if (active) primeMirror(active, devices);
    }),
  );
  api.subscribeDeviceEvents();

  tick(active);
}

function tick(state) {
  if (state.stopped) return;
  try {
    evaluate(state);
  } catch (err) {
    log("warn", `Tick failed: ${err.message}`);
  }
  state.timer = setTimeout(() => tick(state), state.cfg.intervalMs);
  state.timer.unref(); // a pending tick must not keep the process alive
}

function setConfig(config) {
  const api = active && active.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (active) {
    active.stopped = true;
    if (active.timer) clearTimeout(active.timer);
    active = null;
  }
  disposeAll();
  log = null;
}

// Test seams: run one evaluation without waiting on the timer, drive the
// clock, and probe the sun math directly.
async function __tick() {
  if (active) evaluate(active);
}
function __setNow(fn) {
  if (active) active.now = fn;
}
module.exports = { start, setConfig, stop, __setSun, __sunPosition: sunPosition, __tick, __setNow };
