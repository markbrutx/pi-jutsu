# prompt-url-widget

Shows a small header widget above the chat when the first prompt of a session
targets a GitHub PR, issue, or security advisory (the prompt shapes used by
review/analysis automation, e.g. `You are given one or more GitHub PR URLs:
...` or `Analyze GitHub issue(s): ...`).

The widget resolves the URL via the `gh` CLI and displays title, author, and
state, so long automation prompts get a compact, glanceable identity line. It
re-evaluates on session switch.

Requires the [`gh`](https://cli.github.com/) CLI to be authenticated.
Session-switch redraw uses a fork event (`session_switch`); on published pi
the widget still renders for the initial prompt.

## Install

```json
{
  "extensions": ["/path/to/pi-jutsu/extensions/prompt-url-widget"]
}
```
