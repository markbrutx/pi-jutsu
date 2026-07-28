/**
 * Programmatic shadow-clone service.
 *
 * Shadow clones are normally driven by the lead through the shadowclone_*
 * tools. This service lets OTHER extensions (the /flow workflows runner) run a
 * task as a real shadow clone and await its final report as a promise, while
 * the clone stays a first-class citizen of the dashboard: visible, steerable,
 * able to ask the lead questions, pausable on rate limits.
 *
 * Like the worker-run registry, the service lives on globalThis because
 * extensions load in separate jiti module graphs (moduleCache: false): the
 * swarm extension publishes it when shadow clones are enabled, and consumers
 * read it through getCloneService() from their own module copy.
 */
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

export interface CloneTaskProgress {
	lastActivity?: string;
	output?: string;
	/** "provider/model-id" the clone currently runs on. */
	model?: string;
	/** /acc account profile of the clone's provider auth, when known. */
	account?: string;
}

export interface CloneTaskRequest {
	/** Full self-contained task prompt for the clone. */
	task: string;
	cwd: string;
	/** Effective model for the clone; undefined lets the session default apply. */
	model?: Model<Api>;
	modelRegistry: ModelRegistry;
	thinkingLevel: ModelThinkingLevel;
	/** Tool names for the clone session; undefined = the full clone toolset. */
	tools?: string[];
	signal?: AbortSignal;
	onProgress?: (patch: CloneTaskProgress) => void;
}

export interface CloneTaskOutcome {
	name: string;
	/** The clone's final report (with its deterministic files/log footer). */
	output: string;
	failed: boolean;
	stopReason?: string;
	errorMessage?: string;
	logPath: string;
}

export interface CloneService {
	/**
	 * Summon a one-shot clone for the task and resolve with its final report.
	 * Rejects only on summon-time problems (capacity, session creation); task
	 * failures resolve with failed: true. A paused clone (rate limit, manual
	 * pause) keeps the promise pending until it resumes or is dispelled.
	 */
	runTask(request: CloneTaskRequest): Promise<CloneTaskOutcome>;
}

const CLONE_SERVICE_KEY = Symbol.for("pi.swarm.clone-service");

/** Published by the swarm extension while shadow clones are enabled. */
export function publishCloneService(service: CloneService | undefined): void {
	(globalThis as { [CLONE_SERVICE_KEY]?: CloneService })[CLONE_SERVICE_KEY] = service;
}

export function getCloneService(): CloneService | undefined {
	return (globalThis as { [CLONE_SERVICE_KEY]?: CloneService })[CLONE_SERVICE_KEY];
}
