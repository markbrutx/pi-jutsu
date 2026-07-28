/**
 * Occam: a minimal-code ruleset injected into the system prompt, inspired by
 * the "ponytail" skill A/B-tested by JetBrains (measured −15% code / −10%
 * cost with no detectable quality drop). Two lessons from that test shape the
 * design here:
 *
 * - Skills self-activate ZERO times; only forced injection works. We inject
 *   through before_agent_start (lead) and the subagent loader (swarm), never
 *   as a skill.
 * - The "mark shortcuts with a comment" paperwork had 1/80 adherence; it is
 *   dead token weight and is deliberately omitted.
 *
 * The lead injection is gated per model (defaults target the heavy coders:
 * sol and opus). Subagents get the ruleset whenever occam is enabled — they
 * do the bulk of unsupervised code writing, and their spawn model defaults to
 * the lead's anyway.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface OccamSettings {
	enabled: boolean;
	/** Case-insensitive substrings matched against "provider/model-id" for the LEAD session. */
	models: string[];
}

export const OCCAM_DEFAULTS: OccamSettings = {
	enabled: true,
	models: [],
};

const SETTINGS_FILE = "occam-settings.json";

function settingsPath(): string {
	return join(getAgentDir(), SETTINGS_FILE);
}

export function readOccamSettings(): OccamSettings {
	try {
		const raw = JSON.parse(readFileSync(settingsPath(), "utf8")) as Partial<OccamSettings>;
		return {
			enabled: raw.enabled !== false,
			models:
				Array.isArray(raw.models) && raw.models.every((m) => typeof m === "string")
					? raw.models
					: [...OCCAM_DEFAULTS.models],
		};
	} catch {
		return { ...OCCAM_DEFAULTS, models: [...OCCAM_DEFAULTS.models] };
	}
}

export function writeOccamSettings(settings: OccamSettings): void {
	mkdirSync(getAgentDir(), { recursive: true });
	writeFileSync(settingsPath(), `${JSON.stringify(settings, null, 2)}\n`);
}

/** True when the lead-session model matches the configured patterns. */
export function matchesOccamModel(
	settings: OccamSettings,
	model: { provider: string; id: string } | undefined,
): boolean {
	if (!model) return false;
	if (settings.models.length === 0) return true;
	const spec = `${model.provider}/${model.id}`.toLowerCase();
	return settings.models.some((pattern) => spec.includes(pattern.toLowerCase()));
}

export const OCCAM_RULESET = `## Minimal-code ruleset

After you understand the problem — never instead of understanding it — climb this ladder and stop at the first rung that solves it:

1. Does this need to exist at all? If the requirement is already met or the need is speculative, write nothing.
2. Is it already in the codebase? Reuse or extend it instead of adding a parallel implementation.
3. Does the standard library or language runtime do it?
4. Does a native platform feature do it?
5. Does an already-installed dependency do it? Never add a new dependency when an installed one suffices.
6. Can it be one line? Then it is one line.
7. Only then: write the minimum that works.

While writing:
- Operate on values you already have; no wrapper objects or indirection layers created just to hold one step.
- No speculative parameters, options, or generalization for imagined future needs.
- Name an intermediate only when the name carries meaning; otherwise inline it.
- When deleting code solves the task as well as adding code, delete.

Never minimize away: input validation, error handling, security checks, accessibility, or anything explicitly requested. Minimalism applies to structure, not correctness or safety.

Before calling it done, walk the primary flows end to end — including the SECOND cycle of anything cyclic (restart, resubmit, reconnect, reopen): state left over from the first pass breaks second passes far more often than first ones.`;

/**
 * Ruleset for spawned subagents (workers, clones, workflow phases), model-
 * agnostic by design: spawn models default to the lead's, and subagents write
 * most unsupervised code. Read at loader-creation time — workers create a
 * loader per run; a session's clones share one cached loader, so a toggle
 * reaches new clones from the next session (or /reload).
 */
export function occamSubagentRuleset(): string | undefined {
	return readOccamSettings().enabled ? OCCAM_RULESET : undefined;
}
