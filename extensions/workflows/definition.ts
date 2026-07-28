/**
 * Declarative workflow definitions for /flow.
 *
 * A workflow is a JSON file describing sequential PHASES; the tasks inside one
 * phase run in parallel as isolated one-shot subagents (the same leaf machinery
 * as worker_run). Later phases consume earlier phase reports through prompt
 * placeholders, and a phase can fan out one task per item of an earlier
 * phase's output.
 *
 * File locations (project shadows user on name conflict):
 *   <cwd>/.pi/workflows/<name>.json
 *   <agentDir>/workflows/<name>.json
 *
 * Shape:
 *   {
 *     "name": "auth-audit",
 *     "description": "Find routes missing auth checks",
 *     "argsHint": "route dir to audit",
 *     "timeoutSeconds": 3600,
 *     "phases": [
 *       { "title": "Scan",
 *         "tools": ["read", "grep", "find", "ls"],
 *         "tasks": [{ "title": "list routes", "prompt": "List every route file under {{args}}. Output ONLY the list, one path per line." }] },
 *       { "title": "Review", "model": "auto",
 *         "forEach": { "from": "Scan", "split": "lines", "max": 12,
 *           "title": "audit {{item}}", "prompt": "Audit {{item}} for missing auth checks." } },
 *       { "title": "Verify", "model": "anthropic/claude-opus-4-8",
 *         "tasks": [{ "title": "synthesize", "prompt": "Cross-check and rank these findings:\n\n{{prev}}" }] }
 *     ]
 *   }
 *
 * Per-phase `model` is an exact "provider/model-id", absent (inherit the
 * launching session's model), or "auto" (the lead model routes it at launch).
 * Per-phase `agents` picks the executor: "workers" (default, one-shot leaf
 * subagents) or "clones" (real shadow clones: steerable from the dashboard,
 * able to ask the lead questions mid-task; requires clones enabled).
 * Placeholders valid inside prompts and titles: {{args}}, {{prev}},
 * {{phase:Title}}, and {{item}} (forEach phases only).
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { SWARM_TOOL_NAMES } from "../swarm/index.ts";
import { SPAWN_THINKING_LEVELS } from "../swarm/shared.ts";

// Generous safety ceilings only — the model scales phases/tasks/width to the job;
// these exist to stop runaway definitions, not to constrain deliberate wide sweeps.
export const MAX_PHASES = 16;
export const MAX_PHASE_TASKS = 64;
export const FANOUT_DEFAULT_MAX = 10;
/** Fan-out ceiling: wide sweeps are legitimate on cheap models; concurrency still bounds the load. */
export const FANOUT_MAX = 500;
export const MAX_PHASE_CONCURRENCY = 64;
/** Phase `model` value meaning "the lead model chooses at launch". */
export const AUTO_MODEL = "auto";

export type FanoutSplit = "lines" | "sections";
export type PhaseExecutor = "workers" | "clones";

export interface WorkflowTask {
	title: string;
	prompt: string;
}

export interface WorkflowForEach {
	/** Title of the earlier phase whose output is split into items; default = the previous phase. */
	from?: string;
	split: FanoutSplit;
	max: number;
	title: string;
	prompt: string;
}

export interface WorkflowPhase {
	title: string;
	/** Exact "provider/model-id", AUTO_MODEL, or undefined = inherit the launching session's model. */
	model?: string;
	thinking?: ModelThinkingLevel;
	/** Executor for this phase's tasks; undefined = "workers". */
	agents?: PhaseExecutor;
	/** Simultaneous agents inside this phase; default 6 for workers, 4 for clones. */
	concurrency?: number;
	/** Leaf toolset for this phase; undefined = all worker tools. */
	tools?: string[];
	tasks?: WorkflowTask[];
	forEach?: WorkflowForEach;
}

export interface WorkflowDefinition {
	name: string;
	description?: string;
	/** Shown in /flow usage: what {{args}} should contain. */
	argsHint?: string;
	timeoutSeconds?: number;
	phases: WorkflowPhase[];
}

// ─────────────────────────────────────────────
// Placeholders
// ─────────────────────────────────────────────

const PLACEHOLDER_PATTERN = /\{\{\s*([a-zA-Z]+)(?::([^{}]+))?\s*\}\}/g;

export interface Placeholder {
	name: string;
	/** The phase title for {{phase:Title}}. */
	arg?: string;
}

export function collectPlaceholders(template: string): Placeholder[] {
	const found: Placeholder[] = [];
	for (const match of template.matchAll(PLACEHOLDER_PATTERN)) {
		found.push({ name: (match[1] ?? "").toLowerCase(), arg: match[2]?.trim() });
	}
	return found;
}

export interface InterpolationContext {
	args: string;
	/** Fan-out item; undefined outside forEach phases. */
	item?: string;
	/** Formatted reports of completed phases, keyed by lowercased title. */
	phaseReports: ReadonlyMap<string, string>;
	/** Lowercased title of the previous phase, for {{prev}}; undefined in the first phase. */
	previousPhase?: string;
}

/** Expand placeholders; throws on any reference the run cannot satisfy. */
export function interpolate(template: string, ctx: InterpolationContext): string {
	return template.replace(PLACEHOLDER_PATTERN, (match, rawName: string, rawArg: string | undefined) => {
		const name = rawName.toLowerCase();
		if (name === "args") return ctx.args;
		if (name === "item") {
			if (ctx.item === undefined) throw new Error(`${match} is only valid inside a forEach phase.`);
			return ctx.item;
		}
		if (name === "prev") {
			if (!ctx.previousPhase) throw new Error(`${match} has no previous phase.`);
			return ctx.phaseReports.get(ctx.previousPhase) ?? "";
		}
		if (name === "phase") {
			const title = rawArg?.trim().toLowerCase() ?? "";
			const report = ctx.phaseReports.get(title);
			if (report === undefined) throw new Error(`${match} does not reference a completed earlier phase.`);
			return report;
		}
		throw new Error(`Unknown placeholder ${match}. Valid: {{args}}, {{item}}, {{prev}}, {{phase:Title}}.`);
	});
}

/**
 * Split a source phase's raw output into fan-out items. Lines mode strips list
 * markers and markdown headings so "output ONLY the list" survives light prose;
 * duplicates are dropped so a repeated finding never doubles the fan-out.
 */
export function splitFanoutItems(text: string, split: FanoutSplit, max: number): string[] {
	const chunks = split === "sections" ? text.split(/\n\s*\n/) : text.split(/\r?\n/);
	const items: string[] = [];
	const seen = new Set<string>();
	for (const chunk of chunks) {
		let item = chunk.trim();
		if (split === "lines") {
			if (/^#{1,6}\s/.test(item)) continue;
			item = item.replace(/^(?:[-*•]|\d+[.)])\s+/, "").trim();
		}
		if (!item || seen.has(item)) continue;
		seen.add(item);
		items.push(item);
		if (items.length >= max) break;
	}
	return items;
}

// ─────────────────────────────────────────────
// Parsing and validation
// ─────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function asTrimmedString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const THINKING_LEVELS = new Set<string>(SPAWN_THINKING_LEVELS);
const WORKER_TOOLS = new Set<string>(SWARM_TOOL_NAMES);

/**
 * Parse and validate an arbitrary JSON value into a WorkflowDefinition. Unlike
 * settings parsing there is no silent fallback: workflows are user-authored
 * orchestration, so every problem is reported loudly before anything spends tokens.
 */
export function parseWorkflow(raw: unknown, fallbackName?: string): WorkflowDefinition {
	const errors: string[] = [];
	const fail = (): never => {
		throw new Error(`Invalid workflow definition:\n- ${errors.join("\n- ")}`);
	};
	if (!isRecord(raw)) {
		errors.push("the definition must be a JSON object");
		return fail();
	}

	const name = asTrimmedString(raw.name) ?? fallbackName?.trim();
	if (!name) errors.push('"name" is required');

	const rawPhases = Array.isArray(raw.phases) ? raw.phases : undefined;
	if (!rawPhases || rawPhases.length === 0) errors.push('"phases" must be a non-empty array');
	else if (rawPhases.length > MAX_PHASES) errors.push(`at most ${MAX_PHASES} phases are supported`);

	const timeoutSeconds = typeof raw.timeoutSeconds === "number" ? raw.timeoutSeconds : undefined;
	if (timeoutSeconds !== undefined && (timeoutSeconds < 60 || timeoutSeconds > 7200)) {
		errors.push('"timeoutSeconds" must be between 60 and 7200');
	}

	const phases: WorkflowPhase[] = [];
	/** Every declared title (duplicate detection), added as soon as a phase names itself. */
	const declaredTitles = new Set<string>();
	/** Titles of fully processed phases (what {{phase:...}} and forEach.from may reference). */
	const seenTitles = new Set<string>();
	for (const [index, rawPhase] of (rawPhases ?? []).entries()) {
		const label = `phase ${index + 1}`;
		if (!isRecord(rawPhase)) {
			errors.push(`${label}: must be an object`);
			continue;
		}
		const title = asTrimmedString(rawPhase.title);
		if (!title) {
			errors.push(`${label}: "title" is required`);
			continue;
		}
		const titleKey = title.toLowerCase();
		if (declaredTitles.has(titleKey)) errors.push(`${label} ("${title}"): duplicate phase title`);
		declaredTitles.add(titleKey);

		const model = asTrimmedString(rawPhase.model);
		const agents = rawPhase.agents;
		if (agents !== undefined && agents !== "workers" && agents !== "clones") {
			errors.push(`${label} ("${title}"): "agents" must be "workers" or "clones"`);
		}
		const thinking = asTrimmedString(rawPhase.thinking);
		if (thinking && !THINKING_LEVELS.has(thinking)) {
			errors.push(`${label} ("${title}"): unknown thinking level "${thinking}"`);
		}
		const concurrency = rawPhase.concurrency;
		if (
			concurrency !== undefined &&
			(typeof concurrency !== "number" || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_PHASE_CONCURRENCY)
		) {
			errors.push(`${label} ("${title}"): "concurrency" must be an integer between 1 and ${MAX_PHASE_CONCURRENCY}`);
		}
		let tools: string[] | undefined;
		if (rawPhase.tools !== undefined) {
			if (!Array.isArray(rawPhase.tools) || rawPhase.tools.length === 0) {
				errors.push(`${label} ("${title}"): "tools" must be a non-empty array`);
			} else if (!rawPhase.tools.every((tool): tool is string => typeof tool === "string")) {
				errors.push(`${label} ("${title}"): every "tools" entry must be a string`);
			} else {
				tools = rawPhase.tools;
				const unknown = tools.filter((tool) => !WORKER_TOOLS.has(tool));
				if (unknown.length > 0) {
					errors.push(
						`${label} ("${title}"): unknown tools ${unknown.join(", ")} (available: ${[...WORKER_TOOLS].join(", ")})`,
					);
				}
			}
		}

		const hasTasks = rawPhase.tasks !== undefined;
		const hasForEach = rawPhase.forEach !== undefined;
		if (hasTasks === hasForEach) {
			errors.push(`${label} ("${title}"): exactly one of "tasks" or "forEach" is required`);
			continue;
		}

		const validateTemplate = (template: string, where: string, allowItem: boolean) => {
			for (const placeholder of collectPlaceholders(template)) {
				if (placeholder.name === "args") continue;
				if (placeholder.name === "item") {
					if (!allowItem) errors.push(`${label} ("${title}"): {{item}} in ${where} is only valid inside forEach`);
					continue;
				}
				if (placeholder.name === "prev") {
					if (index === 0) errors.push(`${label} ("${title}"): {{prev}} in ${where} has no previous phase`);
					continue;
				}
				if (placeholder.name === "phase") {
					const target = placeholder.arg?.toLowerCase() ?? "";
					if (!seenTitles.has(target)) {
						errors.push(`${label} ("${title}"): {{phase:${placeholder.arg ?? ""}}} in ${where} must reference an earlier phase`);
					}
					continue;
				}
				errors.push(`${label} ("${title}"): unknown placeholder {{${placeholder.name}}} in ${where}`);
			}
		};

		const phase: WorkflowPhase = { title, model, tools };
		if (agents === "workers" || agents === "clones") phase.agents = agents;
		if (typeof concurrency === "number" && Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= MAX_PHASE_CONCURRENCY) {
			phase.concurrency = concurrency;
		}
		if (thinking && THINKING_LEVELS.has(thinking)) phase.thinking = thinking as ModelThinkingLevel;

		if (hasTasks) {
			const rawTasks = Array.isArray(rawPhase.tasks) ? rawPhase.tasks : [];
			if (rawTasks.length === 0) errors.push(`${label} ("${title}"): "tasks" must be non-empty`);
			if (rawTasks.length > MAX_PHASE_TASKS) errors.push(`${label} ("${title}"): at most ${MAX_PHASE_TASKS} tasks per phase`);
			const tasks: WorkflowTask[] = [];
			for (const [taskIndex, rawTask] of rawTasks.entries()) {
				const taskTitle = isRecord(rawTask) ? asTrimmedString(rawTask.title) : undefined;
				const taskPrompt = isRecord(rawTask) ? asTrimmedString(rawTask.prompt) : undefined;
				if (!taskTitle || !taskPrompt) {
					errors.push(`${label} ("${title}") task ${taskIndex + 1}: "title" and "prompt" are required`);
					continue;
				}
				validateTemplate(taskTitle, `task ${taskIndex + 1} title`, false);
				validateTemplate(taskPrompt, `task ${taskIndex + 1} prompt`, false);
				tasks.push({ title: taskTitle, prompt: taskPrompt });
			}
			phase.tasks = tasks;
		} else {
			const rawForEach = rawPhase.forEach;
			if (!isRecord(rawForEach)) {
				errors.push(`${label} ("${title}"): "forEach" must be an object`);
				continue;
			}
			if (index === 0) errors.push(`${label} ("${title}"): forEach has no earlier phase to fan out from`);
			const from = asTrimmedString(rawForEach.from);
			if (from && !seenTitles.has(from.toLowerCase())) {
				errors.push(`${label} ("${title}"): forEach.from "${from}" must name an earlier phase`);
			}
			const split = rawForEach.split === undefined ? "lines" : rawForEach.split;
			if (split !== "lines" && split !== "sections") {
				errors.push(`${label} ("${title}"): forEach.split must be "lines" or "sections"`);
			}
			const max = rawForEach.max === undefined ? FANOUT_DEFAULT_MAX : rawForEach.max;
			if (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > FANOUT_MAX) {
				errors.push(`${label} ("${title}"): forEach.max must be an integer between 1 and ${FANOUT_MAX}`);
			}
			const itemTitle = asTrimmedString(rawForEach.title);
			const itemPrompt = asTrimmedString(rawForEach.prompt);
			if (!itemTitle || !itemPrompt) {
				errors.push(`${label} ("${title}"): forEach "title" and "prompt" are required`);
			} else {
				validateTemplate(itemTitle, "forEach title", true);
				validateTemplate(itemPrompt, "forEach prompt", true);
				if (!collectPlaceholders(itemPrompt).some((p) => p.name === "item")) {
					errors.push(`${label} ("${title}"): forEach prompt must reference {{item}}`);
				}
			}
			if (itemTitle && itemPrompt && (split === "lines" || split === "sections") && typeof max === "number") {
				phase.forEach = { from, split, max, title: itemTitle, prompt: itemPrompt };
			}
		}

		seenTitles.add(titleKey);
		phases.push(phase);
	}

	if (errors.length > 0) return fail();
	return {
		name: name as string,
		description: asTrimmedString(raw.description),
		argsHint: asTrimmedString(raw.argsHint),
		timeoutSeconds,
		phases,
	};
}

// ─────────────────────────────────────────────
// Workflow files
// ─────────────────────────────────────────────

export type WorkflowScope = "project" | "user";

export interface SavedWorkflow {
	definition: WorkflowDefinition;
	path: string;
	scope: WorkflowScope;
}

export function projectWorkflowsDir(cwd: string): string {
	return path.join(cwd, ".pi", "workflows");
}

export function userWorkflowsDir(): string {
	return path.join(getAgentDir(), "workflows");
}

function listJsonFiles(dir: string): string[] {
	try {
		return readdirSync(dir).filter((file) => file.endsWith(".json"));
	} catch {
		return [];
	}
}

/** All saved workflows; a project workflow shadows a user one with the same name. */
export function listWorkflows(cwd: string): SavedWorkflow[] {
	const byName = new Map<string, SavedWorkflow>();
	const scan = (dir: string, scope: WorkflowScope) => {
		for (const file of listJsonFiles(dir)) {
			const filePath = path.join(dir, file);
			try {
				const definition = loadWorkflowFile(filePath);
				const key = definition.name.toLowerCase();
				if (scope === "user" && byName.has(key)) continue;
				byName.set(key, { definition, path: filePath, scope });
			} catch {
				// Broken files surface when addressed by name via findWorkflow; the list stays usable.
			}
		}
	};
	scan(projectWorkflowsDir(cwd), "project");
	scan(userWorkflowsDir(), "user");
	return [...byName.values()].sort((a, b) => a.definition.name.localeCompare(b.definition.name));
}

export function loadWorkflowFile(filePath: string): WorkflowDefinition {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(filePath, "utf8"));
	} catch (error) {
		throw new Error(`Cannot read workflow ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
	}
	try {
		return parseWorkflow(raw, path.basename(filePath, ".json"));
	} catch (error) {
		throw new Error(`${filePath}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** Saved workflow by name (case-insensitive), checked against both file names and definition names. */
export function findWorkflow(cwd: string, name: string): SavedWorkflow | undefined {
	const key = name.trim().toLowerCase();
	if (!key) return undefined;
	for (const dir of [
		{ dir: projectWorkflowsDir(cwd), scope: "project" as const },
		{ dir: userWorkflowsDir(), scope: "user" as const },
	]) {
		const direct = path.join(dir.dir, `${key}.json`);
		if (listJsonFiles(dir.dir).includes(`${key}.json`)) {
			return { definition: loadWorkflowFile(direct), path: direct, scope: dir.scope };
		}
	}
	return listWorkflows(cwd).find((workflow) => workflow.definition.name.toLowerCase() === key);
}

/** Canonical JSON for a definition (used when persisting picker routing back into the file). */
export function serializeWorkflow(definition: WorkflowDefinition): string {
	const phases = definition.phases.map((phase) => ({
		title: phase.title,
		...(phase.model ? { model: phase.model } : {}),
		...(phase.agents ? { agents: phase.agents } : {}),
		...(phase.concurrency ? { concurrency: phase.concurrency } : {}),
		...(phase.thinking ? { thinking: phase.thinking } : {}),
		...(phase.tools ? { tools: phase.tools } : {}),
		...(phase.tasks ? { tasks: phase.tasks } : {}),
		...(phase.forEach
			? {
					forEach: {
						...(phase.forEach.from ? { from: phase.forEach.from } : {}),
						split: phase.forEach.split,
						max: phase.forEach.max,
						title: phase.forEach.title,
						prompt: phase.forEach.prompt,
					},
				}
			: {}),
	}));
	const canonical = {
		name: definition.name,
		...(definition.description ? { description: definition.description } : {}),
		...(definition.argsHint ? { argsHint: definition.argsHint } : {}),
		...(definition.timeoutSeconds ? { timeoutSeconds: definition.timeoutSeconds } : {}),
		phases,
	};
	return `${JSON.stringify(canonical, null, "\t")}\n`;
}

export function saveWorkflow(filePath: string, definition: WorkflowDefinition): void {
	mkdirSync(path.dirname(filePath), { recursive: true });
	writeFileSync(filePath, serializeWorkflow(definition));
}
