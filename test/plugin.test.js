"use strict";

const { test, describe, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const plugin = require("../index.js");

const STATUS_ID = "adaptive-lighting";

let dataDir;
let previousDataDir;
before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "adaptive-lighting-test-"));
  previousDataDir = process.env.DOIMUS_DATA;
  process.env.DOIMUS_DATA = dataDir;
});
after(() => {
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(() => {
  for (const name of fs.readdirSync(dataDir)) {
    fs.rmSync(path.join(dataDir, name), { force: true });
  }
});

// A fake api that records everything the plugin does, mirroring the host's
// real behaviour: on* return disposers, subscribe is answered with a
// snapshot, and events arrive in the shape the hub ships them.
function makeHarness(opts = {}) {
  const h = {
    registered: [],
    updates: [],
    commands: [],
    logs: [],
    eventHandler: null,
    snapshotHandler: null,
    commandHandler: null,
    actionHandler: null,
  };
  h.api = {
    registerDevice: (d) => h.registered.push(d),
    updateDeviceState: (id, st) => h.updates.push({ id, st }),
    setDeviceValue: (id, key, value) => h.commands.push({ id, key, value }),
    subscribeDeviceEvents: () => {
      if (opts.devices) setTimeout(() => h.snapshot(opts.devices), 0);
    },
    onDeviceEvent: (fn) => {
      h.eventHandler = fn;
      return () => {
        if (h.eventHandler === fn) h.eventHandler = null;
      };
    },
    onDeviceSnapshot: (fn) => {
      h.snapshotHandler = fn;
      return () => {
        if (h.snapshotHandler === fn) h.snapshotHandler = null;
      };
    },
    onCommand: (fn) => {
      h.commandHandler = fn;
      return () => {
        if (h.commandHandler === fn) h.commandHandler = null;
      };
    },
    onAction: (fn) => {
      h.actionHandler = fn;
      return () => {
        if (h.actionHandler === fn) h.actionHandler = null;
      };
    },
    log: (level, msg) => h.logs.push({ level, msg }),
  };
  h.snapshot = (devices) => h.snapshotHandler && h.snapshotHandler(devices);
  h.emit = (ev) => h.eventHandler && h.eventHandler(ev);
  h.command = (...a) => h.commandHandler && h.commandHandler(...a);
  h.action = (name) => h.actionHandler(name);
  h.forLight = (id) => h.commands.filter((c) => c.id === id);
  h.clear = () => {
    h.commands.length = 0;
    h.updates.length = 0;
  };
  // start + wait for the subscribe → snapshot round trip, which itself runs
  // the first evaluation.
  h.boot = async () => {
    await new Promise((r) => setTimeout(r, 5));
  };
  return h;
}

const BASE_CONFIG = {
  latitude: 45.5,
  longitude: 9.2,
  max_kelvin: 5000,
  min_kelvin: 2000,
  min_brightness: 20,
  interval_seconds: 60,
  override_minutes: 30,
  override_until_sunrise: false, // tests of the fixed pause opt out of the new default
};

function tunable(id, room, state) {
  return {
    id,
    name: id,
    type: "light",
    room,
    plugin_id: "zigbee",
    capabilities: ["on", "brightness", "color_temp"],
    state: { on: true, brightness: 80, color_temp: 4000, ...state },
  };
}

function fixedSun(altitude) {
  return () => altitude;
}

const DAY_CMDS = [
  ["brightness", 100],
  ["color_temp", 5000],
];
const NIGHT_CMDS = [
  ["brightness", 20],
  ["color_temp", 2000],
];
const sorted = (cmds) =>
  cmds.map((c) => [c.key, c.value]).sort((a, b) => String(a).localeCompare(String(b)));

describe("orchestrator surface", () => {
  test("registers a virtual status device that carries the on-switch", async () => {
    plugin.__setSun(fixedSun(30));
    const h = makeHarness();
    plugin.start(BASE_CONFIG, h.api);
    const status = h.registered.find((d) => d.id === STATUS_ID);
    assert.ok(status, "status device registered");
    assert.strictEqual(status.metadata.virtual, true);
    assert.ok(status.capabilities.includes("on"));
    plugin.stop();
  });

  test("testConfig reports the live curve", async () => {
    plugin.__setSun(fixedSun(30));
    const h = makeHarness();
    plugin.start(BASE_CONFIG, h.api);
    const res = await h.action("testConfig");
    assert.strictEqual(res.ok, true);
    assert.match(res.message, /5000 K at 100%/);
    plugin.stop();
  });

  test("the status device carries a plain-language subtitle", async () => {
    plugin.__setSun(fixedSun(30));
    const h = makeHarness({
      devices: [tunable("bulb-1"), tunable("bulb-2")],
    });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();
    const last = h.registered.filter((d) => d.id === STATUS_ID).pop();
    assert.strictEqual(last.metadata.subtitle, "Following the sun — adapting 2 lights");
    h.command(STATUS_ID, "on", false);
    const paused = h.registered.filter((d) => d.id === STATUS_ID).pop();
    assert.strictEqual(paused.metadata.subtitle, "Paused");
    plugin.stop();
  });
});

describe("the curve", () => {
  test("day ceiling: cool and full brightness; un-adaptable keys skipped", async () => {
    plugin.__setSun(fixedSun(30));
    const devices = [
      tunable("bulb-1", "Living room"),
      {
        id: "dimmable-1",
        name: "dimmable-1",
        type: "light",
        room: "Kitchen",
        plugin_id: "hue",
        capabilities: ["on", "brightness"],
        state: { on: true, brightness: 60 },
      },
    ];
    const h = makeHarness({ devices });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();

    assert.deepStrictEqual(sorted(h.forLight("bulb-1")), DAY_CMDS);
    const c2 = h.forLight("dimmable-1");
    assert.strictEqual(c2.length, 1, "no colour command to a light without the capability");
    assert.strictEqual(c2[0].key, "brightness");

    const moved = h.updates.filter((u) => u.id === STATUS_ID).pop();
    assert.strictEqual(moved.st.lights_adapting, 2, "both on-lights were moved");

    // Idempotent: a second evaluation over unchanged values commands nothing.
    const before = h.commands.length;
    await plugin.__tick();
    assert.strictEqual(h.commands.length, before, "tick is a no-op without changes");
    const idle = h.updates.filter((u) => u.id === STATUS_ID).pop();
    assert.strictEqual(idle.st.lights_adapting, 0, "no commands on an idle tick");
    plugin.stop();
  });

  test("an on-target light is reported as such, not as no lights on", async () => {
    plugin.__setSun(fixedSun(30));
    const atTarget = tunable("bulb-1", "Living room", {
      brightness: 100,
      color_temp: 5000,
    });
    const h = makeHarness({ devices: [atTarget] });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();
    const status = h.updates.filter((u) => u.id === STATUS_ID).pop();
    assert.strictEqual(status.st.lights_adapting, 0);
    const card = h.registered.filter((d) => d.id === STATUS_ID).pop();
    assert.strictEqual(card.metadata.subtitle, "Following the sun — lights are on target");
    plugin.stop();
  });

  test("daytime ceiling is configurable — a sunny morning need not be 100%", async () => {
    plugin.__setSun(fixedSun(30));
    const cfg = { ...BASE_CONFIG, max_brightness: 75 };
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(cfg, h.api);
    await h.boot();
    const cmds = h.forLight("bulb-1");
    const br = cmds.find((c) => c.key === "brightness");
    assert.strictEqual(br.value, 75, "day target respects the configured ceiling");
    plugin.stop();
  });

  test("night floor: warm and dim", async () => {
    plugin.__setSun(fixedSun(-20));
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();
    assert.deepStrictEqual(sorted(h.forLight("bulb-1")), NIGHT_CMDS);
    plugin.stop();
  });

  test("sunset itself is the night floor, not 30 minutes later", async () => {
    plugin.__setSun(fixedSun(0));
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();
    assert.deepStrictEqual(sorted(h.forLight("bulb-1")), NIGHT_CMDS);
    plugin.stop();
  });

  test("an offline light is skipped instead of retried", async () => {
    plugin.__setSun(fixedSun(-20));
    const offline = tunable("bulb-3", "Bedroom", { on: true, online: false });
    const h = makeHarness({ devices: [offline] });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();
    assert.strictEqual(h.forLight("bulb-3").length, 0, "offline light untouched");

    h.emit({
      deviceId: "bulb-3",
      sourcePluginId: "zigbee",
      type: "light",
      capabilities: offline.capabilities,
      state: { online: true },
    });
    await plugin.__tick();
    assert.deepStrictEqual(sorted(h.forLight("bulb-3")), NIGHT_CMDS);
    plugin.stop();
  });

  test("lights that are off are never woken, and adopt the curve when switched on", async () => {
    plugin.__setSun(fixedSun(-20));
    const off = tunable("bulb-2", "Bedroom", { on: false });
    const h = makeHarness({ devices: [off] });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();
    assert.strictEqual(h.forLight("bulb-2").length, 0, "off light untouched");

    h.emit({
      deviceId: "bulb-2",
      sourcePluginId: "zigbee",
      type: "light",
      capabilities: off.capabilities,
      state: { on: true },
    });
    assert.deepStrictEqual(sorted(h.forLight("bulb-2")), NIGHT_CMDS);
    plugin.stop();
  });
});

describe("manual override", () => {
  test("our own echo is not an override; a human value pauses the light", async () => {
    plugin.__setSun(fixedSun(30));
    let nowMs = Date.now();
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();
    plugin.__setNow(() => new Date(nowMs));
    assert.strictEqual(h.forLight("bulb-1").length, 2);

    // Echo of what we issued (even at hardware-rounded values) — no pause.
    h.emit({
      deviceId: "bulb-1",
      sourcePluginId: "zigbee",
      type: "light",
      capabilities: ["on", "brightness", "color_temp"],
      state: { brightness: 99, color_temp: 4985 },
    });
    const before = h.commands.length;
    await plugin.__tick();
    assert.strictEqual(h.commands.length, before, "deadband absorbs echo drift");

    // A human dimmed it to 40% — honour it and stop touching the light.
    h.emit({
      deviceId: "bulb-1",
      sourcePluginId: "zigbee",
      type: "light",
      capabilities: ["on", "brightness", "color_temp"],
      state: { brightness: 40 },
    });
    h.clear();
    await plugin.__tick();
    assert.strictEqual(h.forLight("bulb-1").length, 0, "paused light is left alone");

    // Before the pause expires, nothing.
    nowMs += 29 * 60000;
    await plugin.__tick();
    assert.strictEqual(h.forLight("bulb-1").length, 0);

    // After it, adaptation resumes — for the key the human moved.
    nowMs += 2 * 60000;
    await plugin.__tick();
    const resumed = h.forLight("bulb-1");
    assert.deepStrictEqual(
      resumed.map((c) => [c.key, c.value]),
      [["brightness", 100]],
    );
    plugin.stop();
  });

  test("a hub-originated change pauses immediately without waiting for the owner echo", async () => {
    plugin.__setSun(fixedSun(30));
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();

    // The app/REST path is broadcast by the hub itself before the owning
    // plugin has echoed the hardware result. That event is authoritative
    // enough to start the grace period now, rather than leaving a tick free
    // to roll the user's value back.
    h.emit({
      deviceId: "bulb-1",
      sourcePluginId: "hub",
      type: "light",
      capabilities: ["on", "brightness", "color_temp"],
      state: { brightness: 40 },
    });
    assert.ok(h.logs.some((l) => l.msg.includes("manual brightness change")));

    h.clear();
    await plugin.__tick();
    assert.strictEqual(h.forLight("bulb-1").length, 0, "hub-originated manual change is paused");
    plugin.stop();
  });

  test("a manual change that settles short of the target pauses instead of being rolled back", async () => {
    // The plugin is already driving 80 -> 100 when a human grabs the same
    // slider and settles it at 90 (same direction, short of the target). The
    // intermediate value looks like a bulb ramp, so no pause is claimed on
    // the event itself. Once the confirm window passes with the light settled
    // at 90, the plugin must yield and pause rather than retry 100 and roll the
    // manual change back.
    plugin.__setSun(fixedSun(30));
    let nowMs = Date.now();
    const cfg = { ...BASE_CONFIG, interval_seconds: 10 };
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(cfg, h.api);
    await h.boot();
    plugin.__setNow(() => new Date(nowMs));
    assert.strictEqual(h.forLight("bulb-1").length, 2, "both keys commanded once");

    h.emit({
      deviceId: "bulb-1",
      sourcePluginId: "zigbee",
      type: "light",
      capabilities: ["on", "brightness", "color_temp"],
      state: { brightness: 90 },
    });
    assert.strictEqual(
      h.logs.some((l) => l.msg.includes("manual brightness change")),
      false,
      "a same-direction intermediate value is not an instant pause (ramp ambiguity)",
    );

    h.clear();
    nowMs += 31000; // past the 30s confirm/retry floor
    plugin.__setNow(() => new Date(nowMs));
    await plugin.__tick();

    assert.deepStrictEqual(
      h.forLight("bulb-1").map((c) => [c.key, c.value]),
      [],
      "the settled manual value is not retried or rolled back",
    );
    assert.ok(
      h.logs.some((l) => l.msg.includes("manual brightness change")),
      "the settled value is honoured as a manual override",
    );
    const saved = JSON.parse(
      fs.readFileSync(path.join(dataDir, "doimus-adaptive-lighting.json"), "utf8"),
    );
    assert.ok(saved.pauses["bulb-1"] > Date.now(), "override pause persisted");
    plugin.stop();
  });

  test("the app's switch on the status device pauses everything", async () => {
    plugin.__setSun(fixedSun(30));
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();
    h.clear();
    h.command(STATUS_ID, "on", false);
    await plugin.__tick();
    assert.strictEqual(h.forLight("bulb-1").length, 0, "disabled: no adaptation");
    const status = h.updates.find((u) => u.id === STATUS_ID);
    assert.strictEqual(status.st.on, false, "status reflects the switch");
    plugin.stop();
  });

  test("the master switch survives a plugin restart", async () => {
    plugin.__setSun(fixedSun(30));
    const first = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(BASE_CONFIG, first.api);
    await first.boot();
    first.command(STATUS_ID, "on", false);
    const paused = first.registered.filter((d) => d.id === STATUS_ID).pop();
    assert.strictEqual(paused.state.on, false);
    plugin.stop();

    const restarted = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(BASE_CONFIG, restarted.api);
    await restarted.boot();
    const card = restarted.registered.filter((d) => d.id === STATUS_ID).pop();
    assert.strictEqual(card.state.on, false, "restart does not switch adaptation back on");
    assert.strictEqual(restarted.forLight("bulb-1").length, 0, "no commands while switched off");
    plugin.stop();
  });

  test("a device removed from the hub drops out of the mirror", async () => {
    plugin.__setSun(fixedSun(30));
    const h = makeHarness({ devices: [tunable("bulb-1"), tunable("bulb-2")] });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();
    let status = h.updates.filter((u) => u.id === STATUS_ID).pop();
    assert.strictEqual(status.st.lights_adapting, 2);

    h.snapshot([tunable("bulb-1")]); // bulb-2 was removed on the hub
    h.clear();
    await plugin.__tick();
    status = h.updates.filter((u) => u.id === STATUS_ID).pop();
    const cmd = h.commands.find((c) => c.id === "bulb-2");
    assert.strictEqual(cmd, undefined, "a removed device is never commanded again");
    plugin.stop();
  });

  test("the status card's own echoed values are never a manual override", async () => {
    plugin.__setSun(fixedSun(30));
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();
    h.emit({
      deviceId: STATUS_ID,
      sourcePluginId: "adaptive-lighting",
      type: "sensor",
      state: { brightness: 42, color_temp: 6100 },
    });
    await plugin.__tick();
    assert.strictEqual(
      h.logs.filter((l) => l.msg.includes("manual")).length,
      0,
      "no false manual-change log from our own card",
    );
    const card = h.registered.filter((d) => d.id === STATUS_ID).pop();
    assert.match(card.metadata.subtitle, /on target|adapting/, "no false pause");
    plugin.stop();
  });

  test("a manual pause survives a plugin restart", async () => {
    plugin.__setSun(fixedSun(30));
    const devices = [tunable("bulb-1", "Living room", { brightness: 40 })];
    const h = makeHarness({ devices });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();
    h.emit({
      deviceId: "bulb-1",
      sourcePluginId: "zigbee",
      type: "light",
      capabilities: ["on", "brightness", "color_temp"],
      state: { brightness: 35 }, // a real change; an unchanged echo is not a human
    });
    assert.ok(h.logs.some((l) => l.msg.includes("manual brightness change")));
    plugin.stop();

    const saved = JSON.parse(
      fs.readFileSync(path.join(dataDir, "doimus-adaptive-lighting.json"), "utf8"),
    );
    assert.ok(saved.pauses["bulb-1"] > Date.now(), "pause timestamp persisted");

    const restarted = makeHarness({ devices });
    plugin.start(BASE_CONFIG, restarted.api);
    await restarted.boot();
    assert.strictEqual(
      restarted.forLight("bulb-1").length,
      0,
      "restart does not reclaim a hand-adjusted light",
    );
    const card = restarted.registered.filter((d) => d.id === STATUS_ID).pop();
    assert.match(card.metadata.subtitle, /paused after a manual change/);
    plugin.stop();
  });
});

describe("rooms filter", () => {
  test("only rooms named in config are adapted", async () => {
    plugin.__setSun(fixedSun(30));
    const cfg = { ...BASE_CONFIG, rooms: "Kitchen" };
    const h = makeHarness({
      devices: [tunable("bulb-k", "Kitchen"), tunable("bulb-l", "Living room")],
    });
    plugin.start(cfg, h.api);
    await h.boot();
    assert.ok(h.forLight("bulb-k").length > 0, "Kitchen adapted");
    assert.strictEqual(h.forLight("bulb-l").length, 0, "other room untouched");
    plugin.stop();
  });
});

describe("location config", () => {
  test("without coordinates the plugin runs unconfigured, loudly", async () => {
    plugin.__setSun(fixedSun(30));
    const cfg = { ...BASE_CONFIG, latitude: "", longitude: "", hub_latitude: "", hub_longitude: "" };
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(cfg, h.api);
    await h.boot();
    assert.strictEqual(h.forLight("bulb-1").length, 0, "no adaptation without location");
    const res = await h.action("testConfig");
    assert.strictEqual(res.ok, false);
    assert.match(res.message, /location|latitude/i);
    plugin.stop();
  });

  test("hub-injected coordinates work with no per-plugin location", async () => {
    plugin.__setSun(fixedSun(30));
    const cfg = { ...BASE_CONFIG, latitude: "", longitude: "", hub_latitude: 45.5, hub_longitude: 9.2 };
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(cfg, h.api);
    await h.boot();
    await plugin.__tick();
    assert.ok(h.forLight("bulb-1").length > 0, "adapts from hub coordinates");
    const res = await h.action("testConfig");
    assert.strictEqual(res.ok, true);
    plugin.stop();
  });

  test("per-plugin override wins over hub coordinates", async () => {
    plugin.__setSun(fixedSun(30));
    const cfg = { ...BASE_CONFIG, latitude: 10, longitude: 20, hub_latitude: 45.5, hub_longitude: 9.2 };
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(cfg, h.api);
    await h.boot();
    const res = await h.action("testConfig");
    assert.strictEqual(res.ok, true);
    plugin.stop();
  });
});

describe("device acknowledgement", () => {
  test("a refused command is retried, then reported — never a manual pause", async () => {
    plugin.__setSun(fixedSun(30));
    let nowMs = Date.now();
    const cfg = { ...BASE_CONFIG, interval_seconds: 10 };
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(cfg, h.api);
    await h.boot();
    plugin.__setNow(() => new Date(nowMs));
    assert.strictEqual(h.forLight("bulb-1").length, 2, "both keys commanded once");

    // The bulb ignores the write and reports its original state.
    h.emit({
      deviceId: "bulb-1",
      sourcePluginId: "zigbee",
      type: "light",
      capabilities: ["on", "brightness", "color_temp"],
      state: { brightness: 80, color_temp: 4000 },
    });
    assert.strictEqual(
      h.logs.filter((l) => l.msg.includes("manual")).length,
      0,
      "an unchanged echo of a refused command is not a human override",
    );
    assert.strictEqual(
      h.logs.filter((l) => l.msg.includes("brightness command not reflected")).length,
      1,
      "each mismatch is logged once",
    );

    nowMs += 31000;
    await plugin.__tick();
    assert.strictEqual(h.forLight("bulb-1").length, 4, "first retry");
    nowMs += 31000;
    await plugin.__tick();
    assert.strictEqual(h.forLight("bulb-1").length, 6, "second retry");
    nowMs += 31000;
    await plugin.__tick();
    assert.strictEqual(h.forLight("bulb-1").length, 6, "no further retries");

    const status = h.updates.filter((u) => u.id === STATUS_ID).pop();
    assert.strictEqual(status.st.lights_unresponsive, 1);
    const card = h.registered.filter((d) => d.id === STATUS_ID).pop();
    assert.match(card.metadata.subtitle, /1 light not responding/);
    assert.strictEqual(
      h.logs.filter((l) => l.msg.includes("manual")).length,
      0,
      "still no false pause",
    );
    assert.strictEqual(
      fs.existsSync(path.join(dataDir, "doimus-adaptive-lighting.json")),
      false,
      "no pause was persisted for a device that never moved",
    );

    // A real human change is still honoured after the retries are exhausted.
    h.emit({
      deviceId: "bulb-1",
      sourcePluginId: "zigbee",
      type: "light",
      capabilities: ["on", "brightness", "color_temp"],
      state: { brightness: 12 },
    });
    assert.ok(h.logs.some((l) => l.msg.includes("manual brightness change")));
    plugin.stop();
  });

  test("a matching echo confirms the command and clears the warning", async () => {
    plugin.__setSun(fixedSun(30));
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();
    h.emit({
      deviceId: "bulb-1",
      sourcePluginId: "zigbee",
      type: "light",
      capabilities: ["on", "brightness", "color_temp"],
      state: { brightness: 99, color_temp: 4985 },
    });
    h.clear();
    await plugin.__tick();
    assert.strictEqual(h.commands.length, 0, "confirmed values are on target");
    const status = h.updates.filter((u) => u.id === STATUS_ID).pop();
    assert.strictEqual(status.st.lights_unresponsive, 0);
    plugin.stop();
  });

  test("the hub's echo of our own write is not a device confirmation", async () => {
    plugin.__setSun(fixedSun(30));
    let nowMs = Date.now();
    const cfg = { ...BASE_CONFIG, interval_seconds: 10 };
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(cfg, h.api);
    await h.boot();
    plugin.__setNow(() => new Date(nowMs));
    assert.strictEqual(h.forLight("bulb-1").length, 2);

    h.emit({
      deviceId: "bulb-1",
      sourcePluginId: "adaptive-lighting", // the hub mirroring our own command
      type: "light",
      state: { brightness: 100, color_temp: 5000 },
    });
    nowMs += 31000;
    await plugin.__tick();
    assert.strictEqual(h.forLight("bulb-1").length, 4, "still waiting for the bulb's own echo");
    plugin.stop();
  });

  test("a bulb ramping to the target is progress, not a manual override", async () => {
    plugin.__setSun(fixedSun(30));
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();
    // The bulb transitions 80 → 88 → 96 → 100 on its own; each step moves
    // toward the commanded value, so none of them is a human.
    for (const brightness of [88, 96, 100]) {
      h.emit({
        deviceId: "bulb-1",
        sourcePluginId: "zigbee",
        type: "light",
        capabilities: ["on", "brightness", "color_temp"],
        state: { brightness },
      });
    }
    assert.strictEqual(
      h.logs.filter((l) => l.msg.includes("manual")).length,
      0,
      "a ramp is not a human",
    );
    assert.strictEqual(
      fs.existsSync(path.join(dataDir, "doimus-adaptive-lighting.json")),
      false,
      "no pause persisted for a ramping bulb",
    );
    plugin.stop();
  });

  test("a command the hub rejects leaves the mirror consistent", async () => {
    plugin.__setSun(fixedSun(30));
    // Boots with the hub accepting commands, then starts rejecting them: the
    // plugin must not be left waiting on a pending entry it never recorded.
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();
    let nowMs = Date.now();
    plugin.__setNow(() => new Date(nowMs));
    nowMs += 121000; // past the confirm window: the retry path runs
    h.api.setDeviceValue = () => {
      throw new Error("rate limited");
    };
    await assert.rejects(plugin.__tick(), /rate limited/, "the failure surfaces");
    h.api.setDeviceValue = (id, key, value) => h.commands.push({ id, key, value });
    h.clear();
    await plugin.__tick();
    assert.ok(h.forLight("bulb-1").length > 0, "commanded once the hub accepts again");
    plugin.stop();
  });

  test("an inverted kelvin range is corrected and reported", async () => {
    plugin.__setSun(fixedSun(30));
    const cfg = { ...BASE_CONFIG, min_kelvin: 5000, max_kelvin: 2700 };
    const h = makeHarness();
    plugin.start(cfg, h.api);
    const res = await h.action("testConfig");
    assert.match(res.message, /5000 K/);
    assert.ok(h.logs.some((l) => l.level === "warn" && l.msg.includes("below evening colour")));
    plugin.stop();
  });

  test("an unchanged target is not re-published every tick", async () => {
    plugin.__setSun(fixedSun(30));
    const h = makeHarness();
    plugin.start(BASE_CONFIG, h.api);
    h.clear();
    await plugin.__tick();
    assert.strictEqual(h.updates.length, 0, "same target, same card state — no write");
    plugin.stop();
  });

  test("an expired pause is pruned from disk", async () => {
    plugin.__setSun(fixedSun(30));
    fs.writeFileSync(
      path.join(dataDir, "doimus-adaptive-lighting.json"),
      JSON.stringify({ pauses: { "bulb-1": Date.now() - 1000 }, enabled: true }),
    );
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(BASE_CONFIG, h.api);
    await h.boot();
    const saved = JSON.parse(
      fs.readFileSync(path.join(dataDir, "doimus-adaptive-lighting.json"), "utf8"),
    );
    assert.strictEqual(saved.pauses["bulb-1"], undefined, "expired pause dropped");
    plugin.stop();
  });

  test("night colour defaults to 2700 K when no evening colour is configured", async () => {
    plugin.__setSun(fixedSun(-20));
    const cfg = {
      latitude: 45.5,
      longitude: 9.2,
      max_kelvin: 5000,
      min_brightness: 20,
      max_brightness: 100,
    };
    const h = makeHarness();
    plugin.start(cfg, h.api);
    const res = await h.action("testConfig");
    assert.match(res.message, /2700 K/);
    plugin.stop();
  });
});

describe("night habits", () => {
  test("a manual dim lasts until sunrise by default", async () => {
    // Day 06:00–18:00 UTC, night otherwise — a simple sunrise to verify the
    // pause target without depending on the real calendar.
    plugin.__setSun((date) => (date.getUTCHours() >= 6 && date.getUTCHours() < 18 ? 10 : -10));
    const cfg = { ...BASE_CONFIG, override_until_sunrise: true };
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(cfg, h.api);
    await h.boot();
    plugin.__setNow(() => new Date("2026-11-25T23:00:00Z"));

    h.emit({
      deviceId: "bulb-1",
      sourcePluginId: "zigbee",
      type: "light",
      capabilities: ["on", "brightness", "color_temp"],
      state: { brightness: 12 },
    });
    const saved = JSON.parse(
      fs.readFileSync(path.join(dataDir, "doimus-adaptive-lighting.json"), "utf8"),
    );
    assert.equal(saved.pauses["bulb-1"], Date.parse("2026-11-26T06:00:00Z"));
    assert.ok(h.logs.some((l) => l.msg.includes("pausing until sunrise")));

    h.clear();
    await plugin.__tick();
    assert.equal(h.commands.length, 0, "still paused before sunrise");
    plugin.__setNow(() => new Date("2026-11-26T06:30:00Z"));
    await plugin.__tick();
    assert.ok(h.forLight("bulb-1").length > 0, "adaptation resumes after sunrise");
    plugin.stop();
  });

  test("a daytime manual change pauses to sunset, not through the next day", async () => {
    plugin.__setSun((date) => (date.getUTCHours() >= 6 && date.getUTCHours() < 18 ? 10 : -10));
    const cfg = { ...BASE_CONFIG, override_until_sunrise: true };
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(cfg, h.api);
    await h.boot();
    plugin.__setNow(() => new Date("2026-11-25T14:00:00Z")); // daylight
    h.emit({
      deviceId: "bulb-1",
      sourcePluginId: "zigbee",
      type: "light",
      capabilities: ["on", "brightness", "color_temp"],
      state: { brightness: 12 },
    });
    const saved = JSON.parse(
      fs.readFileSync(path.join(dataDir, "doimus-adaptive-lighting.json"), "utf8"),
    );
    assert.equal(saved.pauses["bulb-1"], Date.parse("2026-11-25T18:00:00Z"), "paused to sunset");
    plugin.stop();
  });

  test("bedtime steps the lights down in the user's local time", async () => {
    plugin.__setSun(fixedSun(-20));
    const cfg = {
      ...BASE_CONFIG,
      bedtime: "22:30",
      bedtime_brightness: 15,
      timezone: "Europe/Rome", // 22:30 CET = 21:30 UTC on this date
    };
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(cfg, h.api);
    plugin.__setNow(() => new Date("2026-11-25T21:30:00Z"));
    await h.boot();
    const br = h.forLight("bulb-1").find((c) => c.key === "brightness");
    assert.equal(br.value, 15);
    const status = h.updates.filter((u) => u.id === STATUS_ID).pop();
    assert.equal(status.st.pre_sleep, true);
    const card = h.registered.filter((d) => d.id === STATUS_ID).pop();
    assert.match(card.metadata.subtitle, /Pre-sleep dimming/);
    await plugin.__tick();
    const settled = h.registered.filter((d) => d.id === STATUS_ID).pop();
    assert.match(settled.metadata.subtitle, /holding 15% until sunrise/);
    plugin.stop();
  });

  test("the pre-sleep step holds through the small hours but not the evening", async () => {
    plugin.__setSun(fixedSun(-20));
    const cfg = {
      ...BASE_CONFIG,
      bedtime: "22:30",
      bedtime_brightness: 15,
      timezone: "Europe/Rome",
    };
    const evening = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(cfg, evening.api);
    plugin.__setNow(() => new Date("2026-11-25T19:00:00Z")); // 20:00 CET
    await evening.boot();
    assert.equal(
      evening.forLight("bulb-1").find((c) => c.key === "brightness").value,
      20,
      "before bedtime the normal night floor still applies",
    );
    plugin.stop();

    const smallHours = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(cfg, smallHours.api);
    plugin.__setNow(() => new Date("2026-11-25T23:30:00Z")); // 00:30 CET
    await smallHours.boot();
    assert.equal(
      smallHours.forLight("bulb-1").find((c) => c.key === "brightness").value,
      15,
      "after midnight the previous evening's window is still in force",
    );
    plugin.stop();
  });

  test("an invalid timezone disables bedtime and says so", async () => {
    plugin.__setSun(fixedSun(-20));
    const cfg = {
      ...BASE_CONFIG,
      bedtime: "22:30",
      bedtime_brightness: 15,
      timezone: "Not/AZone",
    };
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(cfg, h.api);
    await h.boot();
    assert.equal(
      h.forLight("bulb-1").find((c) => c.key === "brightness").value,
      20,
      "no pre-sleep override with an unusable timezone",
    );
    assert.ok(h.logs.some((l) => l.level === "warn" && l.msg.includes("timezone")));
    plugin.stop();
  });
});

describe("sun math (no seams)", () => {
  test("the built-in approximation yields sane curve values for any hour", async () => {
    const h = makeHarness();
    plugin.__setSun(null); // restore the real provider
    plugin.start(BASE_CONFIG, h.api);
    h.snapshot([tunable("bulb-1")]);
    await plugin.__tick();
    // Whatever the hour the test runs at, the status update must carry a
    // plausible altitude and curve values inside the configured range.
    const status = h.updates.find((u) => u.id === STATUS_ID);
    assert.ok(status, "status written on every evaluation");
    const { sun_altitude, color_temp, brightness } = status.st;
    assert.ok(sun_altitude >= -90 && sun_altitude <= 90);
    assert.ok(color_temp >= 2000 && color_temp <= 5000);
    assert.ok(brightness >= 20 && brightness <= 100);
    plugin.stop();
  });

  test("the approximation matches known geometry: solstice noon up, winter midnight down", () => {
    plugin.__setSun(null);
    // Milan (45.5 N, 9.2 E). Summer solstice at 12:00 UTC is ~36 min before
    // solar noon, so altitude lands near 67°.
    const june = plugin.__sunPosition(new Date("2026-06-21T12:00:00Z"), 45.5, 9.2);
    assert.ok(june > 60 && june < 70, `June noon altitude = ${june}`);
    // Winter solstice at 23:00 UTC — middle of the night.
    const dec = plugin.__sunPosition(new Date("2026-12-21T23:00:00Z"), 45.5, 9.2);
    assert.ok(dec < -12, `December midnight altitude = ${dec}`);
    // Equator, equinox noon: near the zenith.
    const eq = plugin.__sunPosition(new Date("2026-03-20T12:00:00Z"), 0.0, 0.0);
    assert.ok(eq > 85, `Equator equinox noon altitude = ${eq}`);
  });

  test("a dark 18:00 in late November is already at the warm night floor", async () => {
    plugin.__setSun(null);
    const h = makeHarness({ devices: [tunable("bulb-1")] });
    plugin.start(BASE_CONFIG, h.api);
    // start already evaluated once on the real clock, so read the tick's
    // status (the last update), not the first one.
    plugin.__setNow(() => new Date("2026-11-25T17:00:00Z")); // 18:00 Europe/Rome
    h.snapshot([tunable("bulb-1")]);
    await plugin.__tick();
    const status = h.updates.filter((u) => u.id === STATUS_ID).pop();
    assert.ok(status.st.sun_altitude < -4, `18:00 altitude = ${status.st.sun_altitude}`);
    assert.strictEqual(status.st.color_temp, 2000);
    assert.strictEqual(status.st.brightness, 20);
    plugin.stop();
  });
});
