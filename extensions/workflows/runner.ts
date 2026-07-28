/**
 * Background workflow runner for /flow.
 *
 * Executes a WorkflowDefinition without blocking the session: phases run
 * sequentially, tasks inside a phase run in parallel on the swarm leaf
 * machinery (runSubagent: overflow recovery, model transitions, live items).
 * The run publishes itself to the shared worker-run registry, so the agents
 * dashboard shows and can cancel every workflow agent exactly like worker
 * runs, and the one-line agents widget tracks it while the chat stays free.
 * The caller receives a promise that resolves with the final report — the
 * extension delivers it back into the conversation as a message.
 */
import { formatSize, truncateHead, type ResourceLoader } from "@earendil-works/pi-coding-agent";
import {
	runSubagent,
	SWARM_TOOL_NAMES,
	truncateWorkerReport,
	type SwarmAgentProgress,
	type SwarmAgentResult,
	type SwarmDetails,
	type SwarmRuntime,
} from "../swarm/index.ts";
import { getCloneService, type CloneService } from "../swarm/clone-service.ts";
import { finishWorkerRun, startWorkerRun, updateWorkerRun } from "../swarm/registry.ts";
import {
	createSubagentLoader,
	createThrottledEmitter,
	formatModelSpec,
	resolveAccountLabel,
	resolveSpawnModel,
	resolveSpawnThinkingLevel,
	truncateSingleLine,
} from "../swarm/shared.ts";
import {
	AUTO_MODEL,
	interpolate,
	splitFanoutItems,
	type PhaseExecutor,
	type WorkflowDefinition,
	type WorkflowPhase,
	type WorkflowTask,
} from "./definition.ts";

export const DEFAULT_FLOW_TIMEOUT_SECONDS = 60 * 60;
/** Simultaneous leaf sessions inside one phase; fan-outs queue beyond this. */
const PHASE_CONCURRENCY = 6;
/** Clone phases run tighter: clones are heavier and share the per-session clone cap. */
const CLONE_PHASE_CONCURRENCY = 4;
const PROGRESS_EMIT_THROTTLE_MS = 100;
/** Budget for one phase's formatted report (interpolated into later prompts). */
const PHASE_REPORT_TOTAL_MAX_BYTES = 48 * 1024;
const PHASE_REPORT_PER_TASK_MAX_BYTES = 16 * 1024;
const PHASE_REPORT_MIN_BYTES = 2 * 1024;

export const WORKFLOW_SUBAGENT_SYSTEM_PROMPT = `You are an isolated workflow-phase subagent (one-shot: you cannot report back or be steered).

Complete the assigned task end-to-end. You may use your available tools to read files, run commands, and edit or write code as the task requires.

Important:
- You run inside one phase of a multi-phase workflow. Sibling tasks run in parallel; later phases consume your report directly. Stay strictly within your task scope.
- Assume siblings cannot see your changes and you cannot see theirs. Do not coordinate.
- Keep context lean: use targeted reads and searches instead of dumping whole large files.
- Final response: exactly what the task asks for. When the task asks for a list, output ONLY the list items, one per line — no prose, no headings, no counts. Otherwise return a concise, complete report of what you did and found. If you could not complete the task, state exactly what blocked you.`;

export interface WorkflowPhaseOutcome {
	title: string;
	ok: number;
	failed: number;
	/** True when the phase never ran (an earlier phase failed or the run was cancelled). */
	skipped: boolean;
}

export interface WorkflowRunResult {
	name: string;
	runId: string;
	status: "done" | "failed";
	phases: WorkflowPhaseOutcome[];
	/** Formatted report of the last completed phase — the run's answer. */
	finalReport: string;
	/** Title of the phase finalReport came from. */
	finalPhase?: string;
	/** "N.M title: error" lines for every failed agent. */
	failures: string[];
	/** Set when the run failed before/outside task execution (startup, fan-out, timeout, cancel). */
	errorMessage?: string;
	totalAgents: number;
	durationMs: number;
}

export interface WorkflowRunHandle {
	runId: string;
	/** Settles with the run outcome; failures resolve (status "failed"), they never reject. */
	done: Promise<WorkflowRunResult>;
}

export interface StartWorkflowRunOptions {
	workflow: WorkflowDefinition;
	args: string;
	runtime: SwarmRuntime;
	/** Model routing overrides keyed by phase title (any case); wins over the phase's own model. */
	modelOverrides?: Record<string, string>;
	/** Origin label for the dashboard ("flow" = launched by /flow, "lead" = via the tool). */
	origin?: string;
	/** Test seams; production uses the swarm leaf runner, loader, and published clone service. */
	runTask?: typeof runSubagent;
	loaderFactory?: typeof createSubagentLoader;
	cloneService?: CloneService;
}

interface ResolvedPhase {
	phase: WorkflowPhase;
	executor: PhaseExecutor;
	model: SwarmRuntime["model"];
	modelSpec?: string;
	account?: string;
	thinking: SwarmRuntime["thinkingLevel"];
	tools: string[];
}

/**
 * Resolve every phase's model, account label, thinking level, and toolset up
 * front, so a bad selection fails the launch loudly instead of a phase dying
 * mid-run. AUTO phases without an override inherit the launching session's model.
 */
function resolvePhases(
	workflow: WorkflowDefinition,
	runtime: SwarmRuntime,
	modelOverrides: Record<string, string>,
	cloneService: CloneService | undefined,
): ResolvedPhase[] {
	const accountLabels = new Map<string, string | undefined>();
	const accountLabel = (provider: string): string | undefined => {
		if (!accountLabels.has(provider)) {
			accountLabels.set(provider, resolveAccountLabel(runtime.modelRegistry.authStorage, provider));
		}
		return accountLabels.get(provider);
	};
	return workflow.phases.map((phase) => {
		const executor: PhaseExecutor = phase.agents ?? "workers";
		if (executor === "clones" && !cloneService) {
			throw new Error(
				`Phase "${phase.title}" wants shadow-clone agents, but no clone service is available. Enable Shadow clones in /agents-settings (applies next session), or set the phase's agents to "workers".`,
			);
		}
		const overrideSpec = modelOverrides[phase.title.toLowerCase()];
		const spec = overrideSpec ?? (phase.model === AUTO_MODEL ? undefined : phase.model);
		let resolved: SwarmRuntime["model"];
		try {
			resolved = resolveSpawnModel(runtime.modelRegistry, spec) ?? runtime.model;
		} catch (error) {
			throw new Error(`Phase "${phase.title}": ${error instanceof Error ? error.message : String(error)}`);
		}
		let thinking: SwarmRuntime["thinkingLevel"];
		try {
			thinking = phase.thinking
				? resolveSpawnThinkingLevel(resolved, phase.thinking)
				: runtime.thinkingLevel;
		} catch (error) {
			throw new Error(`Phase "${phase.title}": ${error instanceof Error ? error.message : String(error)}`);
		}
		return {
			phase,
			executor,
			model: resolved,
			modelSpec: formatModelSpec(resolved),
			account: resolved ? accountLabel(resolved.provider) : undefined,
			thinking,
			tools: phase.tools ?? [...SWARM_TOOL_NAMES],
		};
	});
}

function agentTitle(phaseIndex: number, phase: WorkflowPhase, taskTitle: string): string {
	const prefix = `${phaseIndex + 1}. ${phase.title}`;
	if (taskTitle.toLowerCase() === phase.title.toLowerCase()) return prefix;
	return `${prefix} — ${truncateSingleLine(taskTitle, 80)}`;
}

function isFailed(result: SwarmAgentResult): boolean {
	return result.exitCode !== 0 || result.stopReason !== "stop" || !!result.errorMessage;
}

/** Per-task section of a phase report; failures carry diagnostics so later phases see them. */
function formatTaskResult(result: SwarmAgentResult, taskTitle: string, budget: number): string {
	const diagnostics: string[] = [];
	if (isFailed(result)) diagnostics.push(`This task FAILED (${result.stopReason ?? "no terminal response"}).`);
	if (result.errorMessage) diagnostics.push(`Error: ${truncateSingleLine(result.errorMessage, 500)}`);
	const diagnosticsText = diagnostics.length > 0 ? `${diagnostics.join("\n")}\n\n` : "";
	return `### ${truncateSingleLine(taskTitle, 200)}\n\n${diagnosticsText}${truncateWorkerReport(result.output, budget)}`;
}

/** Task text for a clone-executed workflow task: the prompt plus its place in the run. */
export function buildCloneTaskText(task: WorkflowTask, focus: string): string {
	return `${task.prompt.trim()}

## Workflow context

${focus}
Your final report is consumed directly by the next workflow phase; make it complete and self-contained. Use report_to_lead (kind "question") only when truly blocked on a decision you cannot make yourself.`;
}

/** Focus note appended to every leaf prompt: where this task sits in the workflow. */
export function buildPhaseFocus(workflow: WorkflowDefinition, phaseIndex: number, args: string): string {
	const phase = workflow.phases[phaseIndex];
	const argsNote = args.trim() ? ` Invocation input: ${truncateSingleLine(args, 300)}.` : "";
	return `You are running phase ${phaseIndex + 1}/${workflow.phases.length} ("${phase?.title}") of the "${workflow.name}" workflow. Sibling tasks of this phase run in parallel; later phases build directly on your report.${argsNote}`;
}

/**
 * Launch a workflow in the background. Validation and model resolution happen
 * synchronously — a broken launch throws here, before anything is registered
 * or spent. The returned handle's promise always resolves.
 */
export function startWorkflowRun(options: StartWorkflowRunOptions): WorkflowRunHandle {
	const { workflow, args, runtime } = options;
	const overrides: Record<string, string> = {};
	for (const [title, spec] of Object.entries(options.modelOverrides ?? {})) {
		overrides[title.toLowerCase()] = spec;
	}
	for (const title of Object.keys(overrides)) {
		if (!workflow.phases.some((phase) => phase.title.toLowerCase() === title)) {
			throw new Error(`Model override targets unknown phase "${title}". Phases: ${workflow.phases.map((p) => p.title).join(", ")}.`);
		}
	}
	const cloneService = options.cloneService ?? getCloneService();
	const resolved = resolvePhases(workflow, runtime, overrides, cloneService);
	const runTask = options.runTask ?? runSubagent;
	const loaderFactory = options.loaderFactory ?? createSubagentLoader;
	const timeoutSeconds = workflow.timeoutSeconds ?? DEFAULT_FLOW_TIMEOUT_SECONDS;

	const startedAt = Date.now();
	const plan = workflow.phases.map((phase) => phase.title).join(" → ");
	const details: SwarmDetails = {
		phase: "preparing",
		focus: truncateSingleLine(`${plan}${args.trim() ? ` · args: ${args}` : ""}`, 300),
		agents: [],
		startedAt,
		updatedAt: startedAt,
		model: formatModelSpec(runtime.model),
		thinking: runtime.thinkingLevel,
		account: runtime.model ? resolveAccountLabel(runtime.modelRegistry.authStorage, runtime.model.provider) : undefined,
		// The whole phase plan is visible in the dashboard from launch; fan-out
		// phases carry their cap as an estimate until they materialize.
		flow: {
			name: workflow.name,
			phases: resolved.map((entry) => ({
				title: entry.phase.title,
				state: "pending" as const,
				ok: 0,
				failed: 0,
				total: entry.phase.forEach ? entry.phase.forEach.max : (entry.phase.tasks?.length ?? 0),
				estimate: !!entry.phase.forEach,
				executor: entry.executor,
			})),
		},
	};

	const master = new AbortController();
	const agentAborts = new Map<number, AbortController>();
	/** Agents cancelled from the dashboard before they started (no controller exists yet). */
	const cancelledAgents = new Set<number>();
	let cancelled = false;
	let timedOut = false;

	let runId = "";
	const emitNow = () => updateWorkerRun(runId, structuredClone(details));
	const emitter = createThrottledEmitter(emitNow, PROGRESS_EMIT_THROTTLE_MS);

	const updateAgent = (index: number, patch: Partial<Omit<SwarmAgentProgress, "index" | "title">>) => {
		const agent = details.agents[index];
		if (!agent) return;
		Object.assign(agent, patch);
		details.updatedAt = Date.now();
	};

	const cancel = (agentIndex?: number) => {
		if (agentIndex !== undefined) {
			const agent = details.agents[agentIndex];
			if (agent?.status === "pending" || agent?.status === "running") {
				updateAgent(agentIndex, { lastActivity: "aborting" });
				// A queued agent has no controller yet; remember the cancel so runOne
				// settles it as aborted instead of starting it when a slot frees up.
				cancelledAgents.add(agentIndex);
				agentAborts.get(agentIndex)?.abort();
				emitter.flush();
			}
			return;
		}
		cancelled = true;
		for (const agent of details.agents) {
			if (agent.status === "pending" || agent.status === "running") {
				updateAgent(agent.index, { lastActivity: "aborting" });
			}
		}
		master.abort();
		emitter.flush();
	};
	// Bare name: the dashboard marks flow runs with their own ❖ glyph and phase rows.
	runId = startWorkerRun(options.origin ?? "flow", workflow.name, structuredClone(details), cancel);

	const runTimeout = setTimeout(() => {
		timedOut = true;
		cancel();
	}, timeoutSeconds * 1000);
	runTimeout.unref?.();

	const done = (async (): Promise<WorkflowRunResult> => {
		const outcomes: WorkflowPhaseOutcome[] = workflow.phases.map((phase) => ({
			title: phase.title,
			ok: 0,
			failed: 0,
			skipped: true,
		}));
		const failures: string[] = [];
		/** Formatted phase reports for {{prev}}/{{phase:Title}}, keyed by lowercased title. */
		const phaseReports = new Map<string, string>();
		/** Raw successful outputs per phase, the fan-out source (no headers or diagnostics). */
		const phaseRawOutputs = new Map<string, string>();
		let finalPhase: string | undefined;
		let errorMessage: string | undefined;
		let runFailed = false;

		try {
			details.phase = "executing";
			details.updatedAt = Date.now();
			emitter.flush();
			// Race loader startup against cancellation/timeout: a hung loader must
			// not leave the run (and its registry entry) executing forever.
			const startupAborted = new Promise<never>((_resolve, reject) => {
				const onAbort = () =>
					reject(new Error(timedOut ? `Workflow timed out after ${timeoutSeconds}s during startup.` : "Workflow cancelled during startup."));
				if (master.signal.aborted) onAbort();
				else master.signal.addEventListener("abort", onAbort, { once: true });
			});
			// Clone-only workflows never touch the worker loader.
			const resourceLoader: ResourceLoader | undefined = resolved.some((entry) => entry.executor === "workers")
				? await Promise.race([loaderFactory(runtime.cwd, WORKFLOW_SUBAGENT_SYSTEM_PROMPT), startupAborted])
				: undefined;

			for (const [phaseIndex, resolvedPhase] of resolved.entries()) {
				if (master.signal.aborted) break;
				const phase = resolvedPhase.phase;
				const flowPhase = details.flow?.phases[phaseIndex];
				const previousPhase = phaseIndex > 0 ? workflow.phases[phaseIndex - 1]?.title.toLowerCase() : undefined;

				// Materialize this phase's tasks: static list, or fan-out over an earlier phase's raw output.
				let tasks: WorkflowTask[];
				const forEach = phase.forEach;
				if (forEach) {
					const sourceTitle = (forEach.from ?? workflow.phases[phaseIndex - 1]?.title ?? "").toLowerCase();
					const source = phaseRawOutputs.get(sourceTitle) ?? "";
					const items = splitFanoutItems(source, forEach.split, forEach.max);
					if (items.length === 0) {
						runFailed = true;
						errorMessage = `Phase "${phase.title}": fan-out over "${forEach.from ?? workflow.phases[phaseIndex - 1]?.title}" produced no items.`;
						if (flowPhase) {
							flowPhase.state = "failed";
							flowPhase.total = 0;
							flowPhase.estimate = false;
						}
						break;
					}
					tasks = items.map((item) => ({
						title: interpolate(forEach.title, { args, item, phaseReports, previousPhase }),
						prompt: interpolate(forEach.prompt, { args, item, phaseReports, previousPhase }),
					}));
				} else {
					tasks = (phase.tasks ?? []).map((task) => ({
						title: interpolate(task.title, { args, phaseReports, previousPhase }),
						prompt: interpolate(task.prompt, { args, phaseReports, previousPhase }),
					}));
				}

				const outcome = outcomes[phaseIndex];
				if (outcome) outcome.skipped = false;
				if (flowPhase) {
					flowPhase.state = "running";
					flowPhase.total = tasks.length;
					flowPhase.estimate = false;
				}
				const focus = buildPhaseFocus(workflow, phaseIndex, args);
				const baseIndex = details.agents.length;
				for (const [taskIndex, task] of tasks.entries()) {
					details.agents.push({
						index: baseIndex + taskIndex,
						title: agentTitle(phaseIndex, phase, task.title),
						model: resolvedPhase.modelSpec,
						account: resolvedPhase.account,
						thinking: resolvedPhase.thinking,
						status: "pending",
						lastActivity: "waiting",
						output: "",
						items: [],
						phaseIndex,
					});
				}
				details.updatedAt = Date.now();
				emitter.flush();

				const phaseRuntime: SwarmRuntime = { ...runtime, model: resolvedPhase.model, thinkingLevel: resolvedPhase.thinking };
				const results: SwarmAgentResult[] = new Array(tasks.length);
				let nextTask = 0;
				const runOne = async (taskIndex: number) => {
					const agentIndex = baseIndex + taskIndex;
					const task = tasks[taskIndex] as WorkflowTask;
					if (master.signal.aborted || cancelledAgents.has(agentIndex)) {
						updateAgent(agentIndex, {
							status: "failed",
							lastActivity: timedOut ? "timed out before start" : "aborted before start",
							exitCode: 1,
							stopReason: "aborted",
						});
						results[taskIndex] = {
							index: taskIndex,
							title: task.title,
							exitCode: 1,
							output: "",
							items: [],
							stopReason: "aborted",
						};
						return;
					}
					const controller = new AbortController();
					const abort = () => controller.abort();
					master.signal.addEventListener("abort", abort, { once: true });
					agentAborts.set(agentIndex, controller);
					updateAgent(agentIndex, { status: "running", lastActivity: "starting", startedAt: Date.now() });
					emitter.schedule();
					let result: SwarmAgentResult;
					try {
						if (resolvedPhase.executor === "clones" && cloneService) {
							const outcome = await cloneService.runTask({
								task: buildCloneTaskText(task, focus),
								cwd: runtime.cwd,
								model: resolvedPhase.model,
								modelRegistry: runtime.modelRegistry,
								thinkingLevel: resolvedPhase.thinking,
								// Clones keep their report/wait tools even when the phase restricts the rest.
								tools: phase.tools ? [...phase.tools, "report_to_lead", "wait_for"] : undefined,
								signal: controller.signal,
								onProgress: (patch) => {
									updateAgent(agentIndex, patch);
									emitter.schedule();
								},
							});
							result = {
								index: taskIndex,
								title: task.title,
								exitCode: outcome.failed ? 1 : 0,
								output: outcome.output,
								items: [],
								stopReason: outcome.failed ? (outcome.stopReason ?? "error") : "stop",
								errorMessage: outcome.errorMessage,
							};
						} else {
							result = await runTask({
								runtime: phaseRuntime,
								tools: resolvedPhase.tools,
								index: taskIndex,
								total: tasks.length,
								task,
								focus,
								resourceLoader: resourceLoader as ResourceLoader,
								signal: controller.signal,
								onProgress: (patch) => {
									updateAgent(agentIndex, patch);
									emitter.schedule();
								},
							});
						}
					} catch (error) {
						result = {
							index: taskIndex,
							title: task.title,
							exitCode: 1,
							output: "",
							items: [],
							stopReason: "error",
							errorMessage: error instanceof Error ? error.message : String(error),
						};
					} finally {
						master.signal.removeEventListener("abort", abort);
						agentAborts.delete(agentIndex);
					}
					if (timedOut && isFailed(result)) {
						result = { ...result, errorMessage: result.errorMessage ?? `Workflow timed out after ${timeoutSeconds}s.` };
					}
					results[taskIndex] = result;
					const failed = isFailed(result);
					if (flowPhase) {
						if (failed) flowPhase.failed++;
						else flowPhase.ok++;
					}
					updateAgent(agentIndex, {
						status: failed ? "failed" : "done",
						lastActivity: failed ? "failed" : "completed",
						output: result.output,
						items: result.items,
						exitCode: result.exitCode,
						stopReason: result.stopReason,
						errorMessage: result.errorMessage,
						endedAt: Date.now(),
					});
					emitter.schedule();
				};
				const concurrency =
					phase.concurrency ?? (resolvedPhase.executor === "clones" ? CLONE_PHASE_CONCURRENCY : PHASE_CONCURRENCY);
				const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
					while (nextTask < tasks.length) {
						const taskIndex = nextTask++;
						await runOne(taskIndex);
					}
				});
				await Promise.all(workers);
				emitter.flush();

				const perTaskBudget = Math.min(
					PHASE_REPORT_PER_TASK_MAX_BYTES,
					Math.max(PHASE_REPORT_MIN_BYTES, Math.floor(PHASE_REPORT_TOTAL_MAX_BYTES / Math.max(1, tasks.length))),
				);
				const report = results
					.map((result, taskIndex) => formatTaskResult(result, (tasks[taskIndex] as WorkflowTask).title, perTaskBudget))
					.join("\n\n");
				const rawOutputs = results
					.filter((result) => !isFailed(result))
					.map((result) => result.output.trim())
					.filter(Boolean)
					.join("\n");
				const titleKey = phase.title.toLowerCase();
				phaseReports.set(titleKey, report);
				phaseRawOutputs.set(titleKey, rawOutputs);

				const okCount = results.filter((result) => !isFailed(result)).length;
				const failedCount = results.length - okCount;
				if (outcome) {
					outcome.ok = okCount;
					outcome.failed = failedCount;
				}
				if (flowPhase) {
					flowPhase.ok = okCount;
					flowPhase.failed = failedCount;
					flowPhase.state = okCount === 0 ? "failed" : "done";
				}
				for (const [taskIndex, result] of results.entries()) {
					if (!isFailed(result)) continue;
					failures.push(
						`${phaseIndex + 1}.${taskIndex + 1} ${truncateSingleLine((tasks[taskIndex] as WorkflowTask).title, 80)}: ${truncateSingleLine(result.errorMessage ?? result.stopReason ?? "failed", 200)}`,
					);
				}
				finalPhase = phase.title;
				if (okCount === 0) {
					runFailed = true;
					errorMessage ??= master.signal.aborted
						? timedOut
							? `Workflow timed out after ${timeoutSeconds}s.`
							: "Workflow cancelled."
						: `Phase "${phase.title}": every task failed; later phases were skipped.`;
					break;
				}
			}

			if (master.signal.aborted && !errorMessage) {
				runFailed = true;
				errorMessage = timedOut ? `Workflow timed out after ${timeoutSeconds}s.` : "Workflow cancelled.";
			}
		} catch (error) {
			runFailed = true;
			errorMessage = error instanceof Error ? error.message : String(error);
			for (const agent of details.agents) {
				if (agent.status === "pending" || agent.status === "running") {
					updateAgent(agent.index, { status: "failed", lastActivity: "workflow infrastructure failed", errorMessage });
				}
			}
			for (const flowPhase of details.flow?.phases ?? []) {
				if (flowPhase.state === "running") flowPhase.state = "failed";
			}
		} finally {
			// Phases the run never reached stay visibly "skipped" in the plan.
			if (runFailed) {
				for (const flowPhase of details.flow?.phases ?? []) {
					if (flowPhase.state === "pending") flowPhase.state = "skipped";
				}
			}
			clearTimeout(runTimeout);
		}

		details.phase = runFailed ? "failed" : "done";
		details.updatedAt = Date.now();
		emitter.flush();
		finishWorkerRun(runId, structuredClone(details));

		return {
			name: workflow.name,
			runId,
			status: runFailed ? "failed" : "done",
			phases: outcomes,
			finalReport: finalPhase ? (phaseReports.get(finalPhase.toLowerCase()) ?? "") : "",
			finalPhase,
			failures,
			errorMessage,
			totalAgents: details.agents.length,
			durationMs: Date.now() - startedAt,
		};
	})();

	return { runId, done };
}

const FINAL_REPORT_MAX_BYTES = 16 * 1024;
const FAILURES_SHOWN = 12;

/** Message body delivered to the lead when a background workflow run settles. */
export function buildWorkflowReport(result: WorkflowRunResult): string {
	const minutes = Math.max(1, Math.round(result.durationMs / 60_000));
	const failedTotal = result.phases.reduce((sum, phase) => sum + phase.failed, 0);
	const phaseLine = result.phases
		.map((phase) => (phase.skipped ? `${phase.title} (skipped)` : `${phase.title} ${phase.ok}/${phase.ok + phase.failed}`))
		.join(" → ");
	const header = `Workflow "${result.name}" ${result.status === "done" ? "completed" : "FAILED"} (${result.runId}, ~${minutes}m, ${result.totalAgents} agent${result.totalAgents === 1 ? "" : "s"}${failedTotal > 0 ? `, ${failedTotal} failed` : ""}).`;
	const sections: string[] = [header, `Phases: ${phaseLine}`];
	if (result.errorMessage) sections.push(`Failure: ${result.errorMessage}`);
	if (result.finalReport.trim()) {
		const report = truncateWorkerReport(result.finalReport, FINAL_REPORT_MAX_BYTES);
		sections.push(`## Final phase output — ${result.finalPhase}\n\n${report}`);
	}
	if (result.failures.length > 0) {
		const shown = result.failures.slice(0, FAILURES_SHOWN).map((failure) => `- ${failure}`);
		if (result.failures.length > FAILURES_SHOWN) shown.push(`- +${result.failures.length - FAILURES_SHOWN} more`);
		sections.push(`## Failed agents\n\n${shown.join("\n")}`);
	}
	sections.push(
		"Read the result, verify anything critical, and summarize the outcome for the user. Full per-agent outputs stay in the agents dashboard while the run lingers.",
	);
	const body = sections.join("\n\n");
	const bounded = truncateHead(body, { maxBytes: 24 * 1024, maxLines: 2000 });
	return bounded.truncated ? `${bounded.content}\n\n[Workflow report truncated from ${formatSize(bounded.totalBytes)}.]` : body;
}
