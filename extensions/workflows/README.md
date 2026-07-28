# workflows

`/flow` — declarative multi-phase workflows on the swarm machinery.

A workflow is a JSON file describing sequential **phases**; the tasks inside
one phase run in parallel as isolated one-shot subagents (the same leaf
machinery as `worker_run`). Later phases consume earlier phase reports
through prompt placeholders, and a phase can fan out one task per item of an
earlier phase's output. Runs execute in the **background**: the session stays
free, progress is watched in the agents dashboard (one row per phase, with
live per-phase progress), and the final report arrives as a chat message that
wakes the lead.

Requires the [swarm](../swarm/) extension (same repo directory layout — the
imports are relative). Everything that spends tokens is gated behind the
`workflows` toggle in `/agents-settings`: when off, the `workflow_start`
tool, its schema, and its prompt guidelines are never registered, so the
model's context carries zero workflow overhead.

## Commands

| Command | What it does |
| --- | --- |
| `/flow` (or `/flows`) | List saved workflows. |
| `/flow <name> [args]` | Open the model-routing picker, then run the saved workflow in the background. |
| `/flow <request...>` | No saved match: the lead designs an ad-hoc workflow and launches it via the `workflow_start` tool. |
| `/flow-models <name>` | Reconfigure a saved workflow's model routing without running it. |

## Workflow files

Locations (project shadows user on name conflict):

- `<cwd>/.pi/workflows/<name>.json`
- `<agent-dir>/workflows/<name>.json` (e.g. `~/.pi/agent/workflows/`)

```json
{
  "name": "auth-audit",
  "description": "Find routes missing auth checks",
  "argsHint": "route dir to audit",
  "phases": [
    { "title": "Scan",
      "tools": ["read", "grep", "find", "ls"],
      "tasks": [{ "title": "list routes", "prompt": "List every route file under {{args}}. Output ONLY the list, one path per line." }] },
    { "title": "Review", "model": "auto",
      "forEach": { "from": "Scan", "split": "lines", "max": 12,
        "title": "audit {{item}}", "prompt": "Audit {{item}} for missing auth checks." } },
    { "title": "Verify", "model": "anthropic/claude-opus-4-8",
      "tasks": [{ "title": "synthesize", "prompt": "Cross-check and rank these findings:\n\n{{prev}}" }] }
  ]
}
```

Per phase:

- `model` — exact `"provider/model-id"`, absent (inherit the launching
  session's model), or `"auto"` (the lead model routes it at launch via the
  fullscreen picker, like the `/simplify` council picker).
- `agents` — `"workers"` (default, one-shot leaf subagents) or `"clones"`
  (real shadow clones: steerable from the dashboard, able to ask the lead
  questions mid-task; requires clones enabled in `/agents-settings`).
- `concurrency` — simultaneous agents inside the phase (default 6 for
  workers, 4 for clones; up to 64).
- `tools` — leaf toolset subset (restrict read-only phases to
  `[read, grep, find, ls]`).
- `thinking` — thinking level for the phase's agents.
- Exactly one of `tasks` (explicit parallel tasks) or `forEach` (fan out one
  task per item of an earlier phase's output, split by `lines` or
  `sections`, capped by `max`).

Placeholders in prompts and titles: `{{args}}`, `{{prev}}`,
`{{phase:Title}}`, and `{{item}}` (forEach phases only).

Ceilings are runaway-safety bounds, not targets: 16 phases, 64 explicit
tasks per phase, fan-out up to 500 items (concurrency still bounds the
load).

## Install

Clone the repo (workflows must sit next to swarm), then register both in
`settings.json`:

```json
{
  "extensions": [
    "/path/to/pi-jutsu/extensions/swarm",
    "/path/to/pi-jutsu/extensions/workflows"
  ]
}
```

Then enable Workflows in `/agents-settings`.

Like swarm, requires a `pif` fork build from after the v0.82.1 upstream
sync (per-subagent model runtimes over isolated credential views).
