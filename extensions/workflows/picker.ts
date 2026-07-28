/**
 * Fullscreen model-routing picker for /flow (alt-screen, like the agents
 * dashboard and the /simplify council picker).
 *
 * One row per phase: ←→ cycles the model, `t` cycles the thinking level for
 * the row's current model, `e` toggles the executor (one-shot workers vs
 * steerable shadow clones), `a` sets every phase to auto (the lead model
 * routes at launch). Enter confirms — the choice is persisted into the
 * workflow file — and Esc cancels the launch.
 */
import { getSupportedThinkingLevels, type Api, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { getCloneService } from "../swarm/clone-service.ts";
import { formatModelSpec, resolveSpawnModel } from "../swarm/shared.ts";
import { AUTO_MODEL, type PhaseExecutor, type WorkflowDefinition } from "./definition.ts";

/** Models offered in the routing picker besides "auto" and "lead". */
const ROUTING_MODEL_SHORTLIST = [
	"anthropic/claude-fable-5",
	"anthropic/claude-opus-4-8",
	"openai-codex/gpt-5.6-sol",
	"openai-codex/gpt-5.6-terra",
] as const;

export interface RoutingChoice {
	/** Exact "provider/model-id"; undefined = lead's model, unless auto. */
	spec?: string;
	/** True for "auto — the lead model routes this phase at launch". */
	auto?: boolean;
	label: string;
	/** Resolved model backing this choice, for thinking-level support checks. */
	model?: Model<Api>;
}

export interface PhaseRouting {
	/** "provider/model-id", AUTO_MODEL, or undefined = lead's model. */
	model?: string;
	/** Explicit per-phase thinking; undefined = inherit the session's level. */
	thinking?: ModelThinkingLevel;
	/** Executor for the phase; undefined = workers. */
	agents?: PhaseExecutor;
}

/**
 * Choices for the picker: auto, lead, the shortlist, plus any concrete models
 * already named in the workflow file. Unknown or unauthenticated specs are left
 * out so Enter can never persist a selection that would fail at launch.
 */
export function buildRoutingChoices(ctx: ExtensionCommandContext, workflow: WorkflowDefinition): RoutingChoice[] {
	const leadSpec = formatModelSpec(ctx.model);
	const choices: RoutingChoice[] = [
		{ auto: true, label: "auto — lead decides at launch" },
		{ label: leadSpec ? `lead (${leadSpec})` : "lead (current model)", model: ctx.model },
	];
	// The lead's own spec stays a DISTINCT choice: "lead" follows whatever model the
	// session runs later, an exact spec stays pinned. Deduping them would silently
	// downgrade a saved pin into inherited routing.
	const seen = new Set<string>();
	const fileSpecs = workflow.phases
		.map((phase) => phase.model)
		.filter((spec): spec is string => !!spec && spec !== AUTO_MODEL);
	for (const spec of [...ROUTING_MODEL_SHORTLIST, ...fileSpecs]) {
		if (seen.has(spec)) continue;
		seen.add(spec);
		try {
			const model = resolveSpawnModel(ctx.modelRegistry, spec);
			if (model) choices.push({ spec, label: spec, model });
		} catch {
			// unknown or unauthenticated — leave it out of the picker
		}
	}
	return choices;
}

interface RoutingPickerOptions {
	theme: Theme;
	workflow: WorkflowDefinition;
	choices: readonly RoutingChoice[];
	/** Whether the clone executor is available (shadow clones enabled). */
	clonesAvailable: boolean;
	getHeight: () => number;
	requestRender: () => void;
	/** Routing per phase on Enter; undefined = cancelled (no save, no run). */
	done: (routing: PhaseRouting[] | undefined) => void;
}

export class RoutingPicker {
	focused = false;

	private readonly options: RoutingPickerOptions;
	private readonly selection: number[];
	private readonly thinking: (ModelThinkingLevel | undefined)[];
	private readonly executors: (PhaseExecutor | undefined)[];
	private row = 0;

	constructor(options: RoutingPickerOptions) {
		this.options = options;
		this.selection = options.workflow.phases.map((phase) => {
			if (phase.model === AUTO_MODEL) return 0;
			if (!phase.model) return 1;
			const index = options.choices.findIndex((choice) => choice.spec === phase.model);
			return index >= 0 ? index : 1;
		});
		this.thinking = options.workflow.phases.map((phase) => phase.thinking);
		this.executors = options.workflow.phases.map((phase) => phase.agents);
	}

	private thinkingLevels(row: number): ModelThinkingLevel[] {
		const choice = this.options.choices[this.selection[row] ?? 0];
		// Auto rows resolve at launch; the lead's model is the closest available proxy.
		const model = choice?.model ?? this.options.choices[1]?.model;
		return model ? getSupportedThinkingLevels(model) : [];
	}

	private cycleThinking(row: number): void {
		const levels = this.thinkingLevels(row);
		const cycle: (ModelThinkingLevel | undefined)[] = [undefined, ...levels];
		const current = cycle.indexOf(this.thinking[row]);
		this.thinking[row] = cycle[(Math.max(0, current) + 1) % cycle.length];
	}

	handleInput(data: string): void {
		const rowCount = this.options.workflow.phases.length;
		const choiceCount = this.options.choices.length;

		if (matchesKey(data, "escape")) {
			this.options.done(undefined);
			return;
		}
		if (matchesKey(data, "return")) {
			this.options.done(
				this.selection.map((index, row) => {
					const choice = this.options.choices[index];
					const levels = this.thinkingLevels(row);
					const thinking = this.thinking[row];
					return {
						model: choice?.auto ? AUTO_MODEL : choice?.spec,
						thinking: thinking && levels.includes(thinking) ? thinking : undefined,
						agents: this.executors[row],
					};
				}),
			);
			return;
		}
		if (matchesKey(data, "up")) {
			this.row = (this.row + rowCount - 1) % rowCount;
		} else if (matchesKey(data, "down") || matchesKey(data, "tab")) {
			this.row = (this.row + 1) % rowCount;
		} else if (matchesKey(data, "left")) {
			this.selection[this.row] = ((this.selection[this.row] ?? 0) + choiceCount - 1) % choiceCount;
		} else if (matchesKey(data, "right") || data === " ") {
			this.selection[this.row] = ((this.selection[this.row] ?? 0) + 1) % choiceCount;
		} else if (data === "t") {
			this.cycleThinking(this.row);
		} else if (data === "e" && this.options.clonesAvailable) {
			this.executors[this.row] = (this.executors[this.row] ?? "workers") === "workers" ? "clones" : undefined;
		} else if (data === "a") {
			this.selection.fill(0);
		} else {
			return;
		}
		this.options.requestRender();
	}

	render(width: number): string[] {
		const theme = this.options.theme;
		const workflow = this.options.workflow;
		const height = Math.max(10, this.options.getHeight());
		const lines: string[] = [];
		const bar = (content: string) => truncateToWidth(content, width, "...", true);

		lines.push(bar(` ${theme.bold(theme.fg("warning", "/flow"))}  ${theme.fg("muted", `${workflow.name} — model routing`)}`));
		lines.push(bar(theme.fg("border", "─".repeat(width))));
		lines.push(bar(""));
		lines.push(bar(` ${theme.fg("text", "Route each phase to a model. Saved into the workflow file, then the run starts.")}`));
		lines.push(bar(""));

		const titles = workflow.phases.map((phase, index) => `${index + 1}. ${phase.title}`);
		const titleWidth = Math.max(16, ...titles.map((title) => title.length));
		for (let i = 0; i < titles.length; i++) {
			const phase = workflow.phases[i];
			const choice = this.options.choices[this.selection[i] ?? 0];
			const active = i === this.row;
			const title = (titles[i] ?? "").padEnd(titleWidth);
			const modelCell = ` ◂ ${choice?.label ?? "?"} ▸ `;
			const thinkingLabel = this.thinking[i] ? `thinking ${this.thinking[i]}` : "thinking inherit";
			const executor = this.executors[i] ?? "workers";
			const executorLabel = executor === "clones" ? theme.fg(active ? "accent" : "warning", "⊛ clones") : theme.fg(active ? "accent" : "dim", "⚙ workers");
			const kind = phase?.forEach ? `fan-out ≤${phase.forEach.max}` : `${phase?.tasks?.length ?? 0} task${(phase?.tasks?.length ?? 0) === 1 ? "" : "s"}`;
			const rowText =
				` ${title} ${active ? theme.bg("selectedBg", theme.bold(theme.fg("accent", modelCell))) : theme.fg("dim", modelCell)}` +
				` ${theme.fg(active ? "accent" : "dim", thinkingLabel)}  ${executorLabel}  ${theme.fg("muted", kind)}`;
			lines.push(bar(`${active ? theme.fg("accent", " ▶") : "  "}${rowText}`));
		}

		while (lines.length < height - 2) lines.push(bar(""));
		lines.push(bar(theme.fg("border", "─".repeat(width))));
		const executorHint = this.options.clonesAvailable ? " · e workers/clones" : "";
		lines.push(bar(theme.fg("dim", ` ↑↓ phase · ←→ model · t thinking${executorHint} · a all auto · ⏎ run · esc cancel`)));
		return lines.slice(0, height);
	}

	invalidate(): void {}
	dispose(): void {}
}

const FULLSCREEN_OVERLAY = {
	overlay: true,
	// altScreen: the picker owns the terminal's alternate buffer, so the chat
	// behind never repaints or jumps (same as the agents dashboard).
	overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left", altScreen: true },
} as const;

/** Open the routing picker; resolves undefined when cancelled or outside the TUI. */
export async function pickRouting(
	ctx: ExtensionCommandContext,
	workflow: WorkflowDefinition,
): Promise<PhaseRouting[] | undefined> {
	if (ctx.mode !== "tui") {
		// Non-interactive: keep the file's routing as-is.
		return workflow.phases.map((phase) => ({ model: phase.model, thinking: phase.thinking, agents: phase.agents }));
	}
	const choices = buildRoutingChoices(ctx, workflow);
	const clonesAvailable = getCloneService() !== undefined;
	return ctx.ui.custom<PhaseRouting[] | undefined>(
		(tui, theme, _keybindings, done) =>
			new RoutingPicker({
				theme,
				workflow,
				choices,
				clonesAvailable,
				getHeight: () => tui.terminal.rows,
				requestRender: () => tui.requestRender(),
				done,
			}),
		FULLSCREEN_OVERLAY,
	);
}
