# pi-jutsu

I use **PIF + [Orca](https://orca.dev)** to build software. PIF is my private fork of [pi](https://github.com/earendil-works/pi), the terminal coding agent. Orca is where I keep the worktrees, terminals and agents for each task. This repo is the public part of that setup: [extensions you can load](#extensions) and [techniques you can borrow](#one-feature-from-idea-to-review).

The name comes from the shadow clone jutsu. I can send three agents off to investigate a problem, give one of them a new lead, and keep working in the original conversation. For reviews, two clones get serious assignments. The third is a [court jester](#5-call-the-council).

![The swarm dashboard showing four shadow clones working on the public port of pi-jutsu](docs/dashboard.png)

[Try one extension](#try-one-extension) · [PIF + Orca](#how-i-split-work-between-pif-and-orca) · [Grill me](#1-grill-me-before-writing-code) · [Fold](#3-fold-finished-work) · [Image generation](#4-branch-the-art) · [Council](#5-call-the-council) · [Compatibility](#compatibility)

## Try one extension

With pi installed, start with [ask-user](extensions/ask-user/). It gives the agent a way to ask a question with options, previews and a free-text answer.

```sh
git clone https://github.com/markbrutx/pi-jutsu.git
pi -e "$PWD/pi-jutsu/extensions/ask-user/index.ts"
```

Then try this prompt:

> Use `ask_user` to help me decide when a player earns a daily reward. Show two reset rules and a concrete example for someone who plays at 23:59 and again at 00:01. Recommend one. Don't write code.

To keep it, add the absolute path to the `extensions` array in `~/.pi/agent/settings.json`. Keep the checkout together: some extensions import helpers from neighboring directories.

## How I split work between PIF and Orca

I keep one lead session responsible for the result. A new agent gets a question, a boundary on what it can change, and a description of what to bring back.

| What I need | Where I run it | What comes back |
| --- | --- | --- |
| A few independent answers before I can continue | One-shot workers in PIF (`/workers`) | A batch of reports. The lead waits for all of them. |
| An investigation I might redirect | A background shadow clone in PIF | Updates, questions and a final report. I can steer it by name. |
| A separate implementation or a second agent CLI | A supervised worker in Orca, in a child worktree when it needs its own branch | A terminal I can inspect, with questions and results routed back to the lead. |
| A fresh session to take over | A handoff note and a new Orca tab | A prefilled prompt I can edit before I send it. |

For example, I can ask a clone to trace a double claim while I work on the UI. If I learn it only happens after a reconnect, I send that fact to the same clone. It already knows the request path. If two agents need to edit the same files, I split the branches or give one agent the edits and the other the review.

![Live agents tray above the prompt](docs/tray.png)

In the [public swarm](extensions/swarm/), enable clones and workers in `/agents-settings`, start a new session, then open `/shadowclones` or press `Alt+K`. In my **current PIF setup**, `/worktree <branch>` creates a child under the active Orca worktree. Orca also shows when the lead needs my answer. The Orca bridge isn't bundled here.

## One feature, from idea to review

Suppose I'm adding a daily reward to a game. Here's how I'd run it. **Public** links point to code in this repo. **PIF** and **project** examples show my own commands and skills; the prompts work as recipes without those commands.

### 1. Grill me before writing code

**Project skill:** `/skill:grill-me daily rewards` · **Public:** [ask-user](extensions/ask-user/)

I want the agent to read the code before it interviews me. If the server already uses UTC, it can tell me that. I need to decide whether the player who claimed two minutes ago gets another reward at midnight.

> Read the current rules. Ask only questions the repo can't answer. Start with the decision that unlocks the others. Give me a recommendation I can accept with a simple yes, and a case where it might hurt. After each round, drop questions my answers made irrelevant. Stop at a brief, not an implementation.

If I choose a rolling 24-hour cooldown, there's no point asking me which time zone midnight is in. The brief records the rule, the edge cases, the files it affects and anything still open. I approve that separately from starting the work.

### 2. Give the lead a finish line

**Public:** [goal](extensions/goal/) · [swarm](extensions/swarm/)

```text
/goal --tokens 100k Implement the agreed cooldown. Show that simultaneous claims award once, a retry after a lost response is safe, and the button recovers when the cooldown ends.
```

Once the response shape is agreed, I split the work:

> Give one clone the claim transaction and another the button. Keep their files separate. Ask a third, read-only clone to find a way to claim twice. Bring back the exact sequence of requests, not just a verdict. Run it against the combined change.

Three reports saying “done” don't prove that the button and the server agree.

My current PIF build can also take a brief directly: `/goal --budget 100000 @brief.md`. That budget limits automatic continuations in the lead session, not the spend of separate clones. The public extension uses `--tokens` as shown above.

### 3. Fold finished work

**PIF:** `/fold on` · `/fold status` · `/fold now` · **Public:** [btw](extensions/btw/)

A long investigation can leave pages of logs in the conversation. Once the race is understood, I want the conclusion and a way back to the evidence. Here's what I'd keep:

> Two tabs both passed the eligibility check before either wrote the claim. The transaction now awards once. The parallel-claim test passes. Still open: drop the response after commit and retry from the second tab.

With Fold enabled, the model summarizes completed stretches as it works. The first request and recent turns stay in context. `unfold` can read the original messages back if a detail matters later. Normal compaction is still the safety net.

For a tangent I use `/btw Could a stale tab show the wrong countdown even if the server is correct?` The side thread sees the conversation, but its follow-ups don't enter the main transcript.

### 4. Branch the art

**Project tool:** `codex_generate_image`

I use a named image session for the reward icon. I pass an existing icon as a style reference, request three variants and compare them beside their neighbors at actual UI size, on both light and dark backgrounds. I pick the base before asking for edits.

```json
{
  "session": "art/reward/history",
  "outputPath": "art/reward/blue.png",
  "fromTurn": 1,
  "fromVariant": 2,
  "prompt": "Change only the ribbon to blue. Keep the box, silhouette, angle and padding identical.",
  "background": "transparent"
}
```

That's a follow-up to variant 2, not a new attempt to describe the same box. If the blue version loses the silhouette, I can branch again from the original. I keep the native PNG and generation receipt, check the dimensions and actual alpha channel, then build the shipping asset separately.

### 5. Call the council

**Project skill:** `/skill:council` · **Public:** [simplify](extensions/simplify/)

I fix known problems first. Then I give three independent, read-only reviewers the same brief and diff:

| Reviewer | Question |
| --- | --- |
| Requirements expert | Does the implementation honor the rule we agreed on, including the exact cooldown boundary? |
| Failure expert | What happens if the server commits the reward and the response never reaches the player? |
| Court jester | “Great, the server knows I got the prize. Any plans to tell me?” |

The experts score the work out of ten. The jester doesn't score anything. That last question might uncover a real gap: the retry is safe, but the UI still says the claim failed. I check the reports against the code, fix what holds up and ask for another round. I aim for 9/10 from both experts without adding busywork to chase a score.

For a routine diff I use `/simplify focus on duplicated cooldown logic`. Its default reviewers look at reuse, code quality and efficiency. `/simplify-council` lets me choose their models. That's a different review from the two experts and the jester.

### 6. Show the result, then hand it off

**Public:** [browser](extensions/browser/) · **Project:** `/wr`, `/skill:handoff`, `/to-rc`

I keep a UI pull request in draft until I've seen the actual states: available, pending, claimed, offline and eligible again. I check **390 × 844**, **820 × 1180** and **1440 × 900**, plus light mode on the phone. I open the captures myself, attach them to the task and check the published previews. A path on my laptop isn't evidence a reviewer can see.

For a fresh pair of eyes, I leave a short `handoff.md`: branch, verified behavior, failed attempts, open questions, and the next check. Orca opens a tab with the note ready to send. I deliberately leave Enter to the human. For a release candidate, `/to-rc` sends the integration agent the pushed commit, migration notes, likely conflicts and checks to repeat. A delivery receipt means the handoff arrived, not that the branch was merged.

## When the task is “make it faster”

My project prompt `/hc` picks one hypothesis from a running experiment log. Before touching code, the agent has to reproduce the delay on the base branch. If the benchmark can't see it, the first change is to the benchmark.

> Alternate baseline and candidate runs on the same idle machine. Take ten samples each. Report the median, p75 and an interval for the difference in medians. Keep the end of the user-visible task fixed. Don't warm a cold start or move work past the stopwatch.

If the interval includes zero, I record the attempt as inconclusive. Failed experiments go in the handoff too, so the next session doesn't spend an afternoon rediscovering them.

## Keeping long runs moving

These are **PIF** features in my daily setup:

- **Accounts.** I check `/acc usages` before splitting a large task. `pif usages` opens the same dashboard outside a session. PIF can follow Orca's selected account or pin a different one for a session. I can switch a local clone's account or model without moving its siblings.
- **Timers.** `/timer 45m Check the draft PR's CI and report failures` lets the turn end. A reminder starts another turn. If a provider limit stops a run, automatic resume can wait for the quota reset instead. I don't leave an agent polling in a shell.
- **Browser isolation.** My PIF browser keeps separate state per session, worktree and actor. I can test a two-player flow without signing one player out to sign the other in. The public browser extension uses named profiles instead.

## Extensions

Everything below has source and its own README in this checkout.

| Extension | Use it for |
| --- | --- |
| [swarm](extensions/swarm/) | Steerable shadow clones, parallel workers and the live dashboard. |
| [workflows](extensions/workflows/) | `/flow`: run a repeatable sequence of phases with parallel agents inside each phase. |
| [goal](extensions/goal/) | Continue toward a verifiable objective with an optional token budget. |
| [ask-user](extensions/ask-user/) | Multiple-choice questions, previews, notes and free-text answers. |
| [btw](extensions/btw/) | Side conversations and `/btw-history` outside the main transcript. |
| [simplify](extensions/simplify/) | Review the diff in parallel, then have the lead address the findings. |
| [browser](extensions/browser/) | Drive a browser through the external `agent-browser` CLI. |
| [occam](extensions/occam/) | `/occam`: inject minimal-code rules for selected models and swarm agents. |
| [fallback-guard](extensions/fallback-guard/) | Choose whether to continue, stop or roll back on a compatible fork's model-fallback event. |
| [import-repro](extensions/import-repro/) | `/ir`: import a shared reproduction session from a gist. |
| [prompt-url-widget](extensions/prompt-url-widget/) | Resolve GitHub links in automation prompts into a title and author via `gh`. |
| [telepi-handoff](extensions/telepi-handoff/) | `/handoff`: transfer a session to a separate TelePi Telegram bridge. |
| [redraws](extensions/redraws/) | `/tui`: count full redraws while debugging terminal rendering. |

## Compatibility

This is a collection of snapshots, not a distribution of my private fork. The public extensions target **pi 0.82.1** and the corresponding PIF build. I don't load every extension here into my current setup.

- On that published pi version, start with `ask-user`, `btw`, `goal`, `browser`, `occam`, `import-repro`, `redraws` or `telepi-handoff`. Some overlays and scrolling controls differ. Check the individual READMEs for external dependencies.
- `swarm`, `workflows` and `simplify` rely on fork-specific model runtime and credential APIs. `fallback-guard` and `prompt-url-widget` need matching events for full functionality. The pinned upstream types alone won't pass `npm run check` for the whole collection.
- The Orca integration, Fold, timers, account dashboard, project skills and image tool described above are **not included**. Cloning this repo won't register those commands. For PIF access, [open an issue](https://github.com/markbrutx/pi-jutsu/issues).

## License

[MIT](LICENSE)
