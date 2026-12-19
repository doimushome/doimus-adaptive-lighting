# doimus-adaptive-lighting

Circadian lighting for every light on your hub. Bright and cool through the
day, warm and dim after sunset — automatically, locally, no cloud.

This plugin owns no hardware. It reads the lights other plugins expose
(Hue, Zigbee, Tapo, ESPHome…), computes the sun's position from your
coordinates, and nudges each light along the curve. It is also the reference
**orchestrator**: the pattern any community plugin can use to build logic
*over* Doimus accessories rather than driving one device.

## What it does

- Adapts every light that is **on** — in steps too small to see. A lamp you
  switch on adopts the current curve immediately, so a 23:00 lamp is warm,
  not daylight-white; a light that is off is never woken.
- Honours manual changes: touch a light yourself and it is left alone until
  the next sunrise (configurable back to a fixed 30-minute pause). The pause
  and the card's on/off switch both survive a plugin restart, so reloading the
  hub cannot quietly take control back.
- Optional pre-sleep step: set a bedtime and the lights step down from the
  normal night floor to a deeper level (15% by default) until sunrise. The
  card says "Pre-sleep dimming" while it is active. The hub usually runs in
  UTC, so enter your IANA timezone (e.g. `Europe/Rome`) with the bedtime.
- Only believes a command once the owning plugin echoes the new value back.
  A light that ignores or rejects a command is retried, then reported as "not
  responding" on the status card — it is never mistaken for a human override
  and never falsely reported as on target.
- Only commands `color_temp`/`brightness` on lights that declare them, so
  dimmable-only bulbs just get the brightness curve.
- A virtual **Adaptive Lighting** sensor card shows the current target and
  carries an on/off switch — automations can trigger on it too.

## Setup

1. Set your home's location once in **Settings → Weather** on the hub. The
   plugin uses those coordinates automatically.
2. Install the plugin. Leave **Latitude / Longitude** empty in its config —
   they are overrides for the rare case where the hub's own position is wrong.
3. Optional: restrict to rooms — `Kitchen, Living room`.
4. Toggle the Adaptive Lighting card on the dashboard any time.

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| Latitude / Longitude | hub's location | Override only if the hub itself doesn't know where your home is. |
| Midday colour (K) | 5000 | Colour temperature at the top of the day. |
| Evening colour (K) | 2700 | Colour temperature at night — the warmest most bulbs (including Tuya) can actually reach. |
| Night brightness (%) | 20 | How dim lights go at night. |
| Daytime brightness (%) | 100 | The ceiling at the top of the day — lower it if full brightness in daylight feels like overkill. |
| Rooms to adapt | all | Comma-separated room names; empty means every light. |
| Evaluation interval (s) | 60 | How often the curve is re-applied. |
| Manual change lasts until sunrise | on | Leave a hand-adjusted light alone all night; turn off for the fixed pause below. |
| Pause after manual change (min) | 30 | Fallback pause when "until sunrise" is off. |
| Pre-sleep dimming starts at | off | Local `HH:MM` for the deeper night step, e.g. `22:30`. |
| Pre-sleep brightness (%) | 15 | Level held from bedtime until sunrise, unless someone overrides it. |
| Timezone (IANA) | hub's zone | Set `Europe/Rome`-style zone when the hub runs in UTC and a bedtime is used. |

## Orchestration permissions

This plugin declares the three capabilities that make an orchestrator
possible — `devices:read` (see every device), `devices:write` (command them)
and `devices:virtual` (publish computed ones). See the hub's
[intelligence guide](https://github.com/doimushome/doimus-core/blob/main/docs/intelligence.md)
and [PLUGIN.md §1.3.1](https://github.com/doimushome/doimus-core/blob/main/PLUGIN.md#orchestration-permissions)
for the full contract, or the `doimus-skill` create-plugin guide for the
pattern in five moves.

## Development

```bash
npm test        # node:test, no hub or hardware needed — the plugin logic is
                # exercised through the same API surface the hub exposes
```

## Credits

The algorithm follows the widely documented adaptive/circadian lighting idea
(brightness and colour temperature tracking the sun) and the standard NOAA
low-accuracy solar position approximation. No code was copied; everything
here is written from scratch.

## License

MIT — see [LICENSE.md](LICENSE.md).
