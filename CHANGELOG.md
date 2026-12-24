# Changelog

## 0.2.1

- Fix: intrusion alerts could not be enabled ("Webhook endpoint answered 400"). Diagral sends a test message to check the address, and the plugin now accepts it.

## 0.2.0

- New option, off by default: intrusion alerts. A triggered alarm is shown in Apple Home until it is disarmed. It needs a public HTTPS address, for example through a tunnel: see the README.
- With this option, arming or disarming from the Diagral app shows up in Home without waiting for the next poll.

## 0.1.7

- Polling interval is now limited to 3600 seconds (settings form and code). Larger values overflowed the timer and made the plugin poll continuously.
- README: state clearly that a triggered alarm is not reported to Apple Home.

## 0.1.6

- Settings form: English labels, help texts, standard JSON Schema `required`, serial number and PIN validation.
- Supported Node.js versions are now 22, 24 and 26 (current LTS lines).
- README rewritten in English; continuous integration on Node 22, 24 and 26.

## 0.1.5

- Fix: read `activated_groups` from status responses, so partial arming is reported correctly.
- Single-group installations: "Night" is shown only when HomeKit asked for it, "Away" otherwise.

## 0.1.4

- Stop every call to the Diagral cloud as soon as the PIN code is rejected, to avoid locking the alarm.

## 0.1.3

- Keep polling when the first status read fails (box unreachable) instead of giving up.

## 0.1.2

- Published as `@blckdvc/homebridge-diagral-eone`.

## 0.1.1

- Declare Node.js 26 as supported.

## 0.1.0

- Initial version: Diagral e-One alarm exposed as a HomeKit security system.
