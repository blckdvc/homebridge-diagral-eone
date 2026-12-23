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

## Intrusion alerts (optional)

By default the plugin does **not** tell Apple Home when the alarm goes off: Home only shows the armed or disarmed state. With "Intrusion alerts" enabled, a triggered alarm is shown as such until it is disarmed, and Home can send you a notification.

> Do not rely on it alone. The alert goes through your Internet connection, the Diagral cloud, your tunnel and Homebridge. Keep the siren, the Diagral e-One app and your remote monitoring as your main alerts.

Diagral sends each alert to a public HTTPS address (a webhook), so your Homebridge machine must be reachable from the Internet. A tunnel does this without opening a port on your router. Example with [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel):

1. [Install Tailscale](https://tailscale.com/docs/install/linux) on the Homebridge machine and run `sudo tailscale up`.
2. In the Tailscale console, disable key expiry for this machine, or the tunnel will stop when the key expires. The machine name becomes public: choose a neutral one.
3. Publish the plugin port, then read your address:

   ```sh
   sudo tailscale funnel --bg 18581
   tailscale funnel status
   ```

4. In the plugin settings, enable "Intrusion alerts", paste the address (`https://...ts.net`) and restart Homebridge.
5. Test without the siren: arm, then disarm from the Diagral app. Each action must appear in the Homebridge log as `Diagral notification ...`.

**Never publish the Homebridge UI port (8581).**

- The plugin only listens on `127.0.0.1`, so the tunnel must run on the same machine. In Docker, use host networking.
- It only accepts messages on a secret path, stored in `diagral-eone-webhook.json` (mode 600). Diagral messages are not known to be signed, so this path is the only protection: someone who knew it could raise a false alert, but could not arm or disarm the alarm.
- Diagral accepts **one address per alarm**. If another tool (such as Home Assistant) already uses it, the plugin leaves it alone unless you enable "Replace an existing subscription".
- Disabling the option and restarting removes the subscription. Do this before uninstalling the plugin.
- Codes shown as a triggered alarm: 1130 (intrusion), 1139 (confirmed intrusion) and 1141 (confirmed pre-alarm).

## How it works

- Requests are signed with HMAC-SHA256 of `timestamp.serial.apiKey`.
- State is refreshed by **polling** (60 s by default, from 15 s to 3600 s). The Diagral cloud is rate limited: do not go too low.
- During the exit delay (`TEMPO_GROUP`), the target state is armed and the current state changes only when the delay ends.
- If Diagral rejects the PIN code, the plugin stops every call until Homebridge restarts. Repeated wrong codes lock the alarm for several minutes, so fix the PIN before restarting.
- If the box cannot be reached, the plugin keeps retrying at the polling interval.
- With a single alarm group, full and partial arming are the same thing for the alarm. "Night" is then shown only when it was requested from HomeKit.

## Privacy

The plugin only talks to the Diagral cloud (`appv3.tt-monitor.com`). If you enable intrusion alerts, Diagral also sends its notifications through the tunnel you chose. No analytics, no tracking.

## Not covered yet

Anomalies, sensors, arming by group.

## License

GPL-3.0-or-later (protocol and logic derived from `pydiagral`, GPL-3.0).
