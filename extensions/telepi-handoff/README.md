# telepi-handoff

`/handoff` — hand the current pi session off to TelePi, a Telegram bridge
for pi, and shut down the terminal session. You keep
steering the same session from your phone.

**Requires the separate TelePi companion service** — this extension only
performs the handoff; it does not bridge Telegram itself. Install TelePi
first (`npm install -g @benedict2310/telepi && telepi setup`, or run it from
a source checkout via `TELEPI_DIR`).

Handoff modes (auto-detected, or forced via `TELEPI_HANDOFF_MODE`):

- `launchd` (macOS) — sets `PI_SESSION_PATH` and kickstarts the TelePi
  LaunchAgent (`TELEPI_LAUNCHD_LABEL`, default `com.telepi`).
- `systemd` (Linux) — sets `PI_SESSION_PATH` and restarts `telepi.service`
  (user unit).
- `direct` — launches `telepi start` (or `npx tsx` from `TELEPI_DIR`) as a
  background process, logging to `/tmp/telepi.log`.

The session must be file-backed (not in-memory) to hand off.

## Install

```json
{
  "extensions": ["/path/to/pi-jutsu/extensions/telepi-handoff"]
}
```
