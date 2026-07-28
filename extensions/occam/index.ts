/**
 * /occam — minimal-code ruleset injection for the lead session.
 *
 * Appends the occam ruleset (lib/occam-ruleset.ts) to the system prompt on
 * every turn where the active model matches the configured patterns (default:
 * gpt-5.6-sol and claude-opus). Because the injection is re-evaluated each
 * turn via before_agent_start, switching models with /model transparently
 * enables or disables it — unlike a session-start hook, which fires once.
 *
 * Subagent injection lives in swarm/shared.ts (createSubagentLoader), reading
 * the same settings file. See lib/occam-ruleset.ts for the design rationale.
 *
 * Commands:
 *   /occam          toggle on/off
 *   /occam on|off   explicit switch
 *   /occam status   show state, patterns, and whether the current model matches
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	matchesOccamModel,
	OCCAM_RULESET,
	type OccamSettings,
	readOccamSettings,
	writeOccamSettings,
} from "../lib/occam-ruleset.ts";

export default function (pi: ExtensionAPI) {
	let settings: OccamSettings = readOccamSettings();

	const activeFor = (model: ExtensionContext["model"]): boolean =>
		settings.enabled && matchesOccamModel(settings, model);

	// Persistent footer indicator: always shows occam's state, not only when
	// injecting, so a glance answers "is it on, and does this model get it?".
	// The "right:" key prefix asks the custom footer to right-align it directly
	// under the model block; stock footers render it as a normal status line.
	const updateStatus = (ctx: ExtensionContext): void => {
		ctx.ui.setStatus(
			"right:occam",
			!settings.enabled ? "occam off" : activeFor(ctx.model) ? "✂ occam on" : "occam on · not this model",
		);
	};

	pi.on("session_start", (_event, ctx) => {
		settings = readOccamSettings();
		updateStatus(ctx);
	});

	pi.on("model_select", (_event, ctx) => {
		updateStatus(ctx);
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!activeFor(ctx.model)) return;
		return { systemPrompt: `${event.systemPrompt}\n\n${OCCAM_RULESET}` };
	});

	pi.registerCommand("occam", {
		description: "Minimal-code ruleset: /occam [on|off|status]",
		handler: async (args, ctx) => {
			const arg = args?.trim().toLowerCase() ?? "";
			if (arg === "status") {
				const modelSpec = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none";
				const modelsDesc = settings.models.length === 0 ? "all" : settings.models.join(", ");
				ctx.ui.notify(
					`occam: ${settings.enabled ? "on" : "off"} | models: ${modelsDesc} | ${modelSpec} ${
						activeFor(ctx.model) ? "matches (injecting)" : "does not match"
					}`,
					"info",
				);
				return;
			}
			if (arg && arg !== "on" && arg !== "off") {
				ctx.ui.notify("Usage: /occam [on|off|status]", "warning");
				return;
			}
			settings = { ...settings, enabled: arg ? arg === "on" : !settings.enabled };
			writeOccamSettings(settings);
			updateStatus(ctx);
			ctx.ui.notify(
				settings.enabled
					? `occam on — injects for ${settings.models.length === 0 ? "all models" : `models matching: ${settings.models.join(", ")}`} (and all subagents)`
					: "occam off",
				"info",
			);
		},
	});
}
