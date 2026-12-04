# Herdr systemd sleep inhibitor

A Herdr plugin that holds a logind sleep inhibitor while any Herdr agent is
`working`, and releases it when none is. The machine stays awake through long
agent runs, then goes back to its normal sleep policy.

## Install

```bash
herdr plugin link /path/to/herdr-systemd-inhibit   # local checkout
# or, once published:
herdr plugin install owner/herdr-systemd-inhibit
```

Check it is holding the lock:

```bash
systemd-inhibit --list | grep Herdr
```

## Show it in the UI

Herdr's right-aligned tab-bar status area can run a command and show its last
output line, so point it at `inhibit.mjs --tab`, which prints `☕` while the
lock is held and nothing when it is not:

```toml
[ui]
tab_bar_right = [
  { type = "command", command = "node /path/to/herdr-systemd-inhibit/inhibit.mjs --tab", interval_seconds = 5, timeout_seconds = 2 },
]
```

For a plugin installed from GitHub, print the path to use:

```bash
herdr plugin list --json | jq -r '.result.plugins[] | select(.plugin_id == "herdr-systemd-inhibit") | .plugin_root'
```

The tab bar strips ANSI escapes, so the icon is plain text; change `TAB_ICON`
in `inhibit.mjs` if you prefer something other than `☕`.

## How it works

`inhibit.mjs` has three entry points:

- **Reconcile** (startup hook and every `pane.agent_status_changed`,
  `pane.agent_detected`, `pane.exited`, and `pane.closed` event). It asks the
  Herdr socket for `agent.list`, then starts or stops the inhibitor to match.
  Concurrent runs are serialised with a lock file in `HERDR_PLUGIN_STATE_DIR`.
- **Keeper** (`node inhibit.mjs --keeper`). This is the command run *inside*
  `systemd-inhibit`, so the lock lives exactly as long as that process. It
  polls `agent.list` every 60 seconds and exits when no agent is working, or
  after three failed socket polls because the Herdr server is gone.
- **Tab icon** (`node inhibit.mjs --tab`). Prints `☕` when the keeper is alive,
  nothing otherwise. It reads the pid file and checks that the process still
  looks like `systemd-inhibit`, so a stale file cannot fake the icon.

```
systemd-inhibit --what=sleep --mode=block --who=Herdr --why="1 agent working (pi)" \
  node inhibit.mjs --keeper --socket "$HERDR_SOCKET_PATH"
```

The keeper makes the plugin self-healing: a missed event, a Herdr restart, or a
crashed hook cannot leave the machine permanently awake. Status events start
and stop the lock immediately; the 60 second poll is only a backstop, so at
worst a stale lock survives a minute (about three after the server exits).

`status` is on demand rather than a toast on every transition, because a
multi-turn agent run flips between `working` and `idle` constantly and would
spam the screen.

Only `sleep` is inhibited, so the idle action (screen lock, screensaver) still
behaves normally.

## Notes

- Linux with systemd-logind only. The manifest declares `platforms = ["linux"]`.
- `blocked` agents (waiting for approval or a question) do not hold the lock;
  only `working` does. To change that, edit `ACTIVE_STATUSES` in `inhibit.mjs`.
- Requires `node` and `systemd-inhibit` on `PATH`.
- State lives in `HERDR_PLUGIN_STATE_DIR` (`inhibitor.pid`, `reconcile.lock`),
  or `$XDG_STATE_HOME/herdr/plugins/herdr-systemd-inhibit` when that variable is
  not set, as is the case for the tab-bar command. Deleting those files is
  safe; the next event recreates them.
- Plugin command output, including the one-line start/release log, is available
  with `herdr plugin log herdr-systemd-inhibit`.
