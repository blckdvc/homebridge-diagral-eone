# @blckdvc/homebridge-diagral-eone

[![verified-by-homebridge](https://img.shields.io/badge/homebridge-verified-blueviolet?color=%23491F59&style=flat)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)

Homebridge plugin for **Diagral e-One** alarms (box **DIAG56AAX**), exposed in Apple Home as a security system. It talks to the official Diagral cloud API (the same one used by [`pydiagral`](https://github.com/mguyard/pydiagral)).

> Independent project, not affiliated with Diagral. An alarm is a security device: use at your own risk.

## Requirements

- A Diagral DIAG56AAX box, connected to the Internet, and a Diagral account.
- The box serial number: 14 characters, on the QR code label inside the box.
- The master PIN code: the one you type in the Diagral e-One app to reach the alarm.
- Homebridge 1.8 or 2.x, Node.js 22, 24 or 26.

## Installation

Search for `@blckdvc/homebridge-diagral-eone` in the Homebridge UI plugins tab, or:

```sh
npm install -g @blckdvc/homebridge-diagral-eone
```

## Configuration

Use the plugin settings form in Homebridge UI.

1. Fill in the serial number and the master PIN code.
2. For the **first start only**, fill in your Diagral account email and password.
3. Restart. The plugin creates an API key and stores it in `diagral-eone-keys.json` (mode 600) in the Homebridge storage directory.
4. You can then remove the email and password from the configuration.

The plugin does nothing until it is configured.

| HomeKit mode | Default | Diagral action |
|---|---|---|
| Home | Presence | `presence` |
| Away | Full arming | `start` |
| Night | Partial 1 | `partial_start_1` |
| Off | n/a | `stop` |

Each mode can be reassigned or disabled.

## No intrusion alerts

The plugin does **not** tell Apple Home when the alarm goes off. Home only shows the armed or disarmed state, and you will get no HomeKit notification for an intrusion. Keep relying on the Diagral e-One app, the siren and your remote monitoring for alerts.

## How it works

- Requests are signed with HMAC-SHA256 of `timestamp.serial.apiKey`.
- State is refreshed by **polling** (60 s by default, from 15 s to 3600 s). The Diagral cloud is rate limited: do not go too low.
- During the exit delay (`TEMPO_GROUP`), the target state is armed and the current state changes only when the delay ends.
- If Diagral rejects the PIN code, the plugin stops every call until Homebridge restarts. Repeated wrong codes lock the alarm for several minutes, so fix the PIN before restarting.
- If the box cannot be reached, the plugin keeps retrying at the polling interval.
- With a single alarm group, full and partial arming are the same thing for the alarm. "Night" is then shown only when it was requested from HomeKit.

## Privacy

The plugin only talks to the Diagral cloud (`appv3.tt-monitor.com`). No analytics, no tracking.

## Not covered yet

Triggered alarm reporting, webhooks (push updates), anomalies, sensors, arming by group.

## License

GPL-3.0-or-later (protocol and logic derived from `pydiagral`, GPL-3.0).
