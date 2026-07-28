# occam

Minimal-code ruleset injection: appends a "write less code" ruleset to the
system prompt, forced rather than left to skill self-activation.

## Why forced injection

The design is inspired by the "ponytail" skill A/B-tested by JetBrains
(measured about −15% code / −10% cost with no detectable quality drop). Two
lessons from that test shape this extension:

- Skills self-activate **zero** times. Only forced injection works, so the
  ruleset is appended via `before_agent_start` on every turn — never shipped
  as a skill.
- Bureaucratic addenda ("mark every shortcut with a comment") had 1/80
  adherence in the test; they are dead token weight and are deliberately
  omitted from the ruleset.

## What it does

- **Lead session** — injects the ruleset on every turn. By default ALL models
  get it; optional `models` patterns narrow it (useful if a weak/cheap model
  joins the fleet and minimalism pressure gets risky). Because the gate is
  re-evaluated per turn, switching models with `/model` transparently follows.
  A persistent footer indicator shows the state: `✂ occam on`,
  `occam on · not this model`, or `occam off` (right-aligned under the model
  block with the pif custom footer, a normal status line otherwise).
- **Swarm subagents** — when the [swarm](../swarm/) extension is loaded, all
  spawned subagents (workers, clones, workflow phases) get the ruleset
  whenever occam is enabled, regardless of model: they do the bulk of
  unsupervised code writing. This flows through `createSubagentLoader` in
  `swarm/shared.ts`, which reads the same settings file.

The ruleset itself is a "climb the ladder, stop at the first rung" checklist
(does this need to exist → is it already in the codebase → stdlib → platform →
installed dep → one line → minimum that works), with an explicit carve-out:
validation, error handling, security, and anything explicitly requested are
never minimized away.

## Commands

- `/occam` — toggle on/off
- `/occam on|off` — explicit switch
- `/occam status` — show state, model patterns, and whether the current model
  matches

## Configuration

Persisted in `<agent-dir>/occam-settings.json` (e.g.
`~/.pi/agent/occam-settings.json`):

```json
{
  "enabled": true,
  "models": []
}
```

`models` are case-insensitive substrings matched against
`"provider/model-id"` for the lead session only — an empty list means all
models (the default). Example narrowing: `["gpt-5.6-sol", "claude-opus"]`.
Subagents get the ruleset whenever `enabled` is true.

## Install

Requires [`lib/occam-ruleset.ts`](../lib/occam-ruleset.ts) (kept in this
repo's shared `lib/`). Register in `settings.json`:

```json
{
  "extensions": ["/path/to/pi-jutsu/extensions/occam"]
}
```
