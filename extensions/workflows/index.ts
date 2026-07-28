/**
 * /flow — declarative multi-phase workflows on the swarm machinery.
 *
 * Inspired by dynamic workflows, built on this harness's strengths instead of
 * a script runtime:
 *   - phases run sequentially, tasks inside a phase in parallel, each task an
 *     isolated one-shot leaf subagent (swarm runSubagent: overflow recovery,
 *     live activity items, model/account attribution);
 *   - runs execute in the BACKGROUND: the session stays free, progress is
 *     watched in the agents dashboard (the run publishes to the shared
 *     worker-run registry), and the final report arrives as a chat message
 *     that wakes the lead;
 *   - model routing per phase: a fullscreen picker at launch (like the
 *     /simplify council picker) with an "auto — lead decides" choice that
 *     defers routing of a phase to the lead model.
 *
 * Commands:
 *   /flow                 list saved workflows
 *   /flow <name> [args]   open the routing picker, then run the saved workflow
 *   /flow <request...>    no saved match: the lead designs an ad-hoc workflow
 *                         and launches it via the workflow_start tool
 *   /flows                list saved workflows (same as bare /flow)
 *   /flow-models <name>   reconfigure a saved workflow's routing without running
 *
 * Feature gating: the workflow_start tool (and everything that spends tokens)
 * requires Workflows to be enabled in /agents-settings. When off, the tool, its
 * schema, and its prompt guidelines are never registered, so the model's context
 * carries zero workflow overhead.
 */
import { StringEnum } from "@earendil-works/pi-ai";
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionCommandContext,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { SWARM_TOOL_NAMES, type SwarmRuntime } from "../swarm/index.ts";
import { readSwarmSettings, SPAWN_THINKING_LEVELS, truncateSingleLine } from "../swarm/shared.ts";
import {
	AUTO_MODEL,
	FANOUT_MAX,
	findWorkflow,
	listWorkflows,
	MAX_PHASE_CONCURRENCY,
	MAX_PHASE_TASKS,
	MAX_PHASES,
	parseWorkflow,
	projectWorkflowsDir,
	saveWorkflow,
	type SavedWorkflow,
	type WorkflowDefinition,
} from "./definition.ts";
import { pickRouting } from "./picker.ts";
import { buildWorkflowReport, startWorkflowRun, type WorkflowRunHandle, type WorkflowRunResult } from "./runner.ts";

const WORKFLOW_REPORT_TYPE = "workflow-report";
const DASHBOARD_HINT = process.platform === "darwin" ? "⌥K" : "alt+k";

// ─────────────────────────────────────────────
// workflow_start tool schema
// ─────────────────────────────────────────────

const WorkflowTaskSchema = Type.Object({
	title: Type.String({ description: "Short label for this task, shown in the agents dashboard." }),
	prompt: Type.String({
		description:
			"Self-contained instructions for this isolated subagent. May use {{args}}, {{prev}}, {{phase:Title}}.",
	}),
});

const WorkflowForEachSchema = Type.Object({
	from: Type.Optional(Type.String({ description: "Earlier phase whose raw output is split into items. Default: the previous phase." })),
	split: Type.Optional(
		StringEnum(["lines", "sections"] as const, {
			description: 'How the source output becomes items: "lines" (one per line) or "sections" (blank-line separated). Default lines.',
		}),
	),
	max: Type.Optional(Type.Integer({ minimum: 1, maximum: FANOUT_MAX, description: `Item cap, at most ${FANOUT_MAX}. Default 10.` })),
	title: Type.String({ description: "Task title template; may use {{item}}." }),
	prompt: Type.String({ description: "Task prompt template; MUST use {{item}}." }),
});

const WorkflowPhaseSchema = Type.Object({
	title: Type.String({ description: "Unique phase title." }),
	model: Type.Optional(
		Type.String({
			description:
				'Exact "provider/model-id" from --list-models for every task in this phase. Omit to inherit your model. Match capability to difficulty: cheap models for mechanical scans, strong models for synthesis.',
		}),
	),
	thinking: Type.Optional(StringEnum(SPAWN_THINKING_LEVELS, { description: "Thinking level for this phase's agents." })),
	agents: Type.Optional(
		StringEnum(["workers", "clones"] as const, {
			description:
				'Executor: "workers" (default, one-shot leaf subagents) or "clones" (steerable shadow clones that appear individually in the dashboard and can ask you questions via report_to_lead mid-task; requires shadow clones enabled). Prefer clones for long, risky, or ambiguous tasks.',
		}),
	),
	concurrency: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: MAX_PHASE_CONCURRENCY,
			description:
				"Simultaneous agents inside this phase (default 6 for workers, 4 for clones). Scale it yourself: wide (16-64) is fine on cheap fast models; keep expensive models narrower. Mind provider rate limits.",
		}),
	),
	tools: Type.Optional(
		Type.Array(Type.String(), {
			description: `Leaf toolset subset of ${SWARM_TOOL_NAMES.join("/")}. Restrict read-only phases to [read, grep, find, ls].`,
		}),
	),
	tasks: Type.Optional(
		Type.Array(WorkflowTaskSchema, {
			minItems: 1,
			maxItems: MAX_PHASE_TASKS,
			description: "Parallel tasks of this phase. Exactly one of tasks or forEach.",
		}),
	),
	forEach: Type.Optional(WorkflowForEachSchema),
});

const WorkflowInlineSchema = Type.Object({
	name: Type.String({ description: "Short workflow name (used in reports and the dashboard)." }),
	description: Type.Optional(Type.String()),
	timeoutSeconds: Type.Optional(Type.Number({ minimum: 60, maximum: 7200 })),
	phases: Type.Array(WorkflowPhaseSchema, {
		minItems: 1,
		maxItems: MAX_PHASES,
		description:
			"Sequential phases. Later phases consume earlier reports via {{prev}} / {{phase:Title}}; make the LAST phase synthesize the final answer — only its output is delivered as the run's result.",
	}),
});

const StartParamsSchema = Type.Object({
	name: Type.Optional(
		Type.String({ description: "Saved workflow name (.pi/workflows or the agent dir). Provide name OR workflow." }),
	),
	workflow: Type.Optional(WorkflowInlineSchema),
	args: Type.Optional(Type.String({ description: "Invocation input, substituted for {{args}} in prompts." })),
	models: Type.Optional(
		Type.Array(
			Type.Object({
				phase: Type.String({ description: "Phase title to route." }),
				model: Type.String({ description: 'Exact "provider/model-id" from --list-models.' }),
			}),
			{ description: 'Model routing per phase: required for phases whose model is "auto", allowed for any phase.' },
		),
	),
});

type StartParams = Static<typeof StartParamsSchema>;

interface WorkflowStartDetails {
	name: string;
	runId: string;
	plan: string[];
}

// ─────────────────────────────────────────────
// Prompts queued for the lead
// ─────────────────────────────────────────────

export function buildAdhocFlowPrompt(request: string): string {
	return `# Workflow: Design and Launch

Call the \`workflow_start\` tool exactly once with an inline \`workflow\` definition designed for the user request below. The run executes in the background; its report arrives later as a message.

Design rules:
- 2-${MAX_PHASES} sequential phases; the tasks inside a phase run in parallel as isolated one-shot subagents that cannot see each other.
- Static tasks: 1-${MAX_PHASE_TASKS} per phase, each self-contained and non-overlapping (no two tasks touching the same files).
- Fan-out: instead of \`tasks\`, a phase may set \`forEach\` to run one task per item of an earlier phase's output (up to ${FANOUT_MAX} items). A discovery phase that feeds a fan-out must instruct its task to output ONLY the list, one item per line. Wide sweeps (dozens or hundreds of items, \`concurrency\` 16-64) are fine on cheap fast models; keep expensive models narrow. Scale width to the task yourself; the caps are runaway-safety ceilings, not targets.
- Placeholders in prompts: {{args}} (invocation input), {{prev}} (previous phase report), {{phase:Title}} (named earlier phase report), {{item}} (fan-out item).
- Only the FINAL phase's output is delivered as the run's result, so make it synthesize, cross-check, and answer.
- Route models per phase (\`model\`: exact "provider/model-id" from --list-models): cheap/fast models for mechanical scans, strong models for judgment and synthesis. Omit to inherit your model.
- Pick the executor per phase (\`agents\`): "workers" (default, one-shot) or "clones" — steerable shadow clones that can ask you questions mid-task and are watched individually in the dashboard; prefer clones for long, risky, or ambiguous phases (requires shadow clones enabled).
- Restrict read-only phases to \`tools\`: ["read", "grep", "find", "ls"].

After the tool confirms the launch, tell the user the workflow is running (watchable in the agents dashboard) and continue with other work — never poll or wait for it. If the user wants to reuse the workflow, save the same definition to .pi/workflows/<name>.json.

## User Request

${request.trim()}`;
}

export function buildAutoRoutePrompt(workflow: WorkflowDefinition, args: string): string {
	const autoPhases = workflow.phases
		.filter((phase) => phase.model === AUTO_MODEL)
		.map((phase) => {
			const job = phase.forEach
				? `fan-out ≤${phase.forEach.max}: ${truncateSingleLine(phase.forEach.prompt, 160)}`
				: truncateSingleLine(phase.tasks?.map((task) => task.title).join("; ") ?? "", 160);
			return `- "${phase.title}": ${job}`;
		})
		.join("\n");
	const argsLine = args.trim() ? ` and args: ${JSON.stringify(args.trim())}` : "";
	return `# Workflow launch: ${workflow.name}

Call the \`workflow_start\` tool exactly once with name: "${workflow.name}"${argsLine}.

These phases have model routing set to "auto" — choose an exact "provider/model-id" from --list-models for each via the \`models\` parameter, matching model capability to the phase's job:
${autoPhases}

Then continue with other work; the run executes in the background and its report arrives as a message.`;
}

// ─────────────────────────────────────────────
// Launch + report delivery
// ─────────────────────────────────────────────

function deliverWorkflowReport(pi: ExtensionAPI, result: WorkflowRunResult): void {
	pi.sendMessage(
		{
			customType: WORKFLOW_REPORT_TYPE,
			content: buildWorkflowReport(result),
			display: true,
			details: { name: result.name, runId: result.runId, status: result.status },
		},
		{ triggerTurn: true, deliverAs: "followUp" },
	);
}

function launchWorkflow(
	pi: ExtensionAPI,
	runtime: SwarmRuntime,
	workflow: WorkflowDefinition,
	args: string,
	modelOverrides: Record<string, string>,
	origin: string,
): WorkflowRunHandle {
	const handle = startWorkflowRun({ workflow, args, runtime, modelOverrides, origin });
	handle.done
		.then((result) => deliverWorkflowReport(pi, result))
		.catch(() => {
			// Delivery is best-effort: the session may have been torn down or reloaded
			// while the run finished. The run's outcome stays visible in the dashboard.
		});
	return handle;
}

function queueInstructionMessage(pi: ExtensionAPI, ctx: ExtensionCommandContext, prompt: string): void {
	pi.sendMessage(
		{ customType: "flow-command", content: prompt, display: false },
		{ triggerTurn: true, deliverAs: ctx.isIdle() ? "steer" : "followUp" },
	);
}

// ─────────────────────────────────────────────
// Rendering
// ─────────────────────────────────────────────

function renderStartCall(params: StartParams, theme: Theme) {
	const name = params.name ?? params.workflow?.name ?? "workflow";
	const argsText = params.args?.trim() ? theme.fg("dim", ` ${truncateSingleLine(params.args, 60)}`) : "";
	const routed = params.models?.length ? theme.fg("dim", ` · ${params.models.map((m) => `${m.phase}→${m.model}`).join(", ")}`) : "";
	return new Text(theme.fg("toolTitle", theme.bold("workflow_start")) + theme.fg("accent", ` ${name}`) + argsText + routed, 0, 0);
}

function renderStartResult(result: AgentToolResult<WorkflowStartDetails>, theme: Theme) {
	const details = result.details;
	if (!details) return new Text(result.content.find((part) => part.type === "text")?.text ?? "", 0, 0);
	let text = `${theme.fg("toolTitle", theme.bold("workflow_start"))} ${theme.fg("success", `started ${details.runId}`)} ${theme.fg("accent", details.name)}`;
	for (const line of details.plan) text += `\n${theme.fg("muted", `  ${line}`)}`;
	text += `\n${theme.fg("dim", `  running in the background · watch: agents dashboard (${DASHBOARD_HINT}) · report arrives as a message`)}`;
	return new Text(text, 0, 0);
}

function describePlan(workflow: WorkflowDefinition, overrides: Record<string, string>): string[] {
	return workflow.phases.map((phase, index) => {
		const override = overrides[phase.title.toLowerCase()];
		const model = override ?? (phase.model === AUTO_MODEL ? undefined : phase.model);
		const modelNote = model ? ` · ${model}` : "";
		const executorNote = phase.agents === "clones" ? " · clones" : "";
		const shape = phase.forEach ? `fan-out ≤${phase.forEach.max}` : `${phase.tasks?.length ?? 0} task${(phase.tasks?.length ?? 0) === 1 ? "" : "s"}`;
		return `${index + 1}. ${phase.title} (${shape}${modelNote}${executorNote})`;
	});
}

/**
 * Resolve "/flow <input>" against saved workflows: the LONGEST saved name that
 * prefixes the input (whole-token boundary) wins, and the remainder becomes
 * {{args}}. Multiword names therefore work even though args follow unquoted.
 * Throws when the input directly addresses a broken workflow file.
 */
export function resolveFlowInvocation(
	cwd: string,
	input: string,
): { saved: SavedWorkflow; args: string } | undefined {
	const trimmed = input.trim();
	const tokens = trimmed.split(/\s+/);
	let best: { saved: SavedWorkflow; args: string } | undefined;
	for (let count = 1; count <= tokens.length; count++) {
		const candidate = tokens.slice(0, count).join(" ");
		const saved = findWorkflow(cwd, candidate);
		if (saved) best = { saved, args: tokens.slice(count).join(" ") };
	}
	return best;
}

function formatWorkflowList(workflows: SavedWorkflow[], cwd: string): string {
	if (workflows.length === 0) {
		return `No saved workflows. Add one to ${projectWorkflowsDir(cwd)}/<name>.json, or run /flow <request> to have the lead design and launch one ad-hoc.`;
	}
	const lines = workflows.map((workflow) => {
		const hint = workflow.definition.argsHint ? ` <${workflow.definition.argsHint}>` : "";
		const description = workflow.definition.description ? ` — ${workflow.definition.description}` : "";
		return `  /flow ${workflow.definition.name}${hint}${description} (${workflow.scope})`;
	});
	return `Saved workflows:\n${lines.join("\n")}\nAlso: /flow <request> designs one ad-hoc · /flow-models <name> reconfigures routing.`;
}

// ─────────────────────────────────────────────
// Extension entry
// ─────────────────────────────────────────────

export default function workflowsExtension(pi: ExtensionAPI) {
	const settings = readSwarmSettings();

	const requireWorkflows = (ctx: ExtensionCommandContext): boolean => {
		if (settings.workflows) return true;
		ctx.ui.notify("Workflows are off. Enable Workflows in /agents-settings first (applies next session).", "error");
		return false;
	};

	if (settings.workflows) {
		pi.registerTool<typeof StartParamsSchema, WorkflowStartDetails>({
			name: "workflow_start",
			label: "Workflow Start",
			description:
				`Launch a declarative multi-phase workflow in the BACKGROUND and return immediately. Phases run sequentially; the tasks inside a phase run in parallel as isolated one-shot subagents. Later phases consume earlier reports via {{prev}}/{{phase:Title}}, and a phase can fan out one task per item of an earlier phase's output (forEach + {{item}}). Provide a saved workflow \`name\` or an inline \`workflow\` definition. Your turn is NOT blocked: the run is watchable in the agents dashboard (${DASHBOARD_HINT}) and its final report arrives later as a message that starts a new turn.`,
			promptSnippet:
				"Launch a background multi-phase workflow: sequential phases of parallel one-shot subagents, per-phase model routing, report delivered as a message when done.",
			promptGuidelines: [
				"Use workflow_start when the user invokes /flow or asks for a multi-phase / fan-out workflow. It returns immediately; NEVER poll or wait for the run — continue other work or end your turn.",
				'Messages starting with "Workflow" (customType workflow-report) are background run completions: read the final output, verify anything critical, and summarize the outcome for the user.',
				'Route models per phase: pass an exact "provider/model-id" for phases that deserve a different model; phases marked "auto" in a saved workflow REQUIRE an entry in the models parameter chosen by you.',
			],
			parameters: StartParamsSchema,
			async execute(_toolCallId, params: StartParams, _signal, _onUpdate, ctx) {
				let workflow: WorkflowDefinition;
				if (params.name) {
					const saved = findWorkflow(ctx.cwd, params.name);
					if (!saved) {
						const available = listWorkflows(ctx.cwd)
							.map((entry) => entry.definition.name)
							.join(", ");
						throw new Error(`No saved workflow "${params.name}". Available: ${available || "none"}. Pass an inline \`workflow\` to run ad-hoc.`);
					}
					workflow = saved.definition;
				} else if (params.workflow) {
					workflow = parseWorkflow(params.workflow);
				} else {
					throw new Error("Provide a saved workflow `name` or an inline `workflow` definition.");
				}
				const overrides: Record<string, string> = {};
				for (const entry of params.models ?? []) overrides[entry.phase.toLowerCase()] = entry.model;
				const unrouted = workflow.phases.filter(
					(phase) => phase.model === AUTO_MODEL && !overrides[phase.title.toLowerCase()],
				);
				if (unrouted.length > 0) {
					throw new Error(
						`Phases ${unrouted.map((phase) => `"${phase.title}"`).join(", ")} are set to "auto": choose a model for each via the models parameter.`,
					);
				}
				const runtime: SwarmRuntime = {
					cwd: ctx.cwd,
					model: ctx.model,
					modelRegistry: ctx.modelRegistry,
					thinkingLevel: pi.getThinkingLevel(),
				};
				const handle = launchWorkflow(pi, runtime, workflow, params.args ?? "", overrides, "lead");
				const plan = describePlan(workflow, overrides);
				return {
					content: [
						{
							type: "text",
							text: `Workflow "${workflow.name}" started in the background (run ${handle.runId}).\nPlan:\n${plan.map((line) => `  ${line}`).join("\n")}\nDo not wait or poll: continue with other work or end your turn. The final report arrives automatically as a message; the user can watch progress in the agents dashboard.`,
						},
					],
					details: { name: workflow.name, runId: handle.runId, plan },
				};
			},
			renderCall: renderStartCall,
			renderResult: (result, _opts, theme) => renderStartResult(result, theme),
		});
	}

	pi.registerCommand("flow", {
		description: "Run a saved workflow (background phases of parallel subagents), or design one ad-hoc",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (!trimmed) {
				ctx.ui.notify(formatWorkflowList(listWorkflows(ctx.cwd), ctx.cwd), "info");
				return;
			}
			let invocation: { saved: SavedWorkflow; args: string } | undefined;
			try {
				invocation = resolveFlowInvocation(ctx.cwd, trimmed);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				return;
			}
			if (!requireWorkflows(ctx)) return;

			if (!invocation) {
				// No saved workflow by that name: the whole input is an ad-hoc request for the lead.
				if (!ctx.isIdle()) await ctx.waitForIdle();
				queueInstructionMessage(pi, ctx, buildAdhocFlowPrompt(trimmed));
				return;
			}
			const saved = invocation.saved;

			const routing = await pickRouting(ctx, saved.definition);
			if (!routing) {
				ctx.ui.notify(`Workflow "${saved.definition.name}" launch cancelled.`, "info");
				return;
			}
			const definition: WorkflowDefinition = {
				...saved.definition,
				phases: saved.definition.phases.map((phase, index) => ({
					...phase,
					model: routing[index]?.model,
					thinking: routing[index]?.thinking,
					agents: routing[index]?.agents,
				})),
			};
			try {
				saveWorkflow(saved.path, definition);
			} catch (error) {
				ctx.ui.notify(`Could not persist routing: ${error instanceof Error ? error.message : String(error)}`, "warning");
			}

			const flowArgs = invocation.args;
			if (definition.phases.some((phase) => phase.model === AUTO_MODEL)) {
				// Auto-routed phases: the lead picks their models and launches via workflow_start.
				if (!ctx.isIdle()) await ctx.waitForIdle();
				queueInstructionMessage(pi, ctx, buildAutoRoutePrompt(definition, flowArgs));
				return;
			}
			try {
				const runtime: SwarmRuntime = {
					cwd: ctx.cwd,
					model: ctx.model,
					modelRegistry: ctx.modelRegistry,
					thinkingLevel: pi.getThinkingLevel(),
				};
				const handle = launchWorkflow(pi, runtime, definition, flowArgs, {}, "flow");
				ctx.ui.notify(
					`Workflow "${definition.name}" started (${handle.runId}). Watch: agents dashboard (${DASHBOARD_HINT}); the report arrives in chat.`,
					"info",
				);
			} catch (error) {
				ctx.ui.notify(`Workflow launch failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});

	pi.registerCommand("flows", {
		description: "List saved workflows",
		handler: async (_args, ctx) => {
			ctx.ui.notify(formatWorkflowList(listWorkflows(ctx.cwd), ctx.cwd), "info");
		},
	});

	pi.registerCommand("flow-models", {
		description: "Reconfigure a saved workflow's per-phase model routing (no run)",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/flow-models requires interactive mode", "error");
				return;
			}
			const name = args.trim();
			if (!name) {
				ctx.ui.notify("Usage: /flow-models <name>", "warning");
				return;
			}
			let saved: SavedWorkflow | undefined;
			try {
				saved = findWorkflow(ctx.cwd, name);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				return;
			}
			if (!saved) {
				ctx.ui.notify(`No saved workflow "${name}".`, "error");
				return;
			}
			const routing = await pickRouting(ctx, saved.definition);
			if (!routing) return;
			const definition: WorkflowDefinition = {
				...saved.definition,
				phases: saved.definition.phases.map((phase, index) => ({
					...phase,
					model: routing[index]?.model,
					thinking: routing[index]?.thinking,
					agents: routing[index]?.agents,
				})),
			};
			saveWorkflow(saved.path, definition);
			ctx.ui.notify(
				`Routing saved: ${definition.phases.map((phase) => `${phase.title}=${phase.model ?? "lead"}`).join(", ")}`,
				"info",
			);
		},
	});
}
