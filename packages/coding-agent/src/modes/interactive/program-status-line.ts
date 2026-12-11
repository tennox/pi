import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "../../core/agent-session.ts";
import type { ModelRegistry } from "../../core/model-registry.ts";

/** Completes one status prompt. Returns undefined when the call produced no usable line. */
export type StatusLineCompleter = (prompt: string) => Promise<string | undefined>;

export interface ProgramStatusLineOptions {
	/** Generates the line; failures surface as undefined and are swallowed by the caller's fallback. */
	complete: StatusLineCompleter;
	/** The plain task name (the session name) told to the model. */
	task: () => string | undefined;
	/** Receives each generated line; the program status reporter shows it as the record's `msg`. */
	onLine: (line: string) => void;
	/** Minimum time between generations. Defaults to {@link DEFAULT_THROTTLE_MS}. */
	throttleMs?: number;
}

/** One generation per 15s at most: enough to follow a run, cheap on the pinned model. */
export const DEFAULT_THROTTLE_MS = 15_000;

/**
 * The LLM-generated `msg` of the program status record: one short line of what the agent is doing
 * ("refactoring the resolver", "waiting on a build"). It watches the agent's events, keeps a small
 * activity digest, and asks {@link ProgramStatusLineOptions.complete} for a fresh line at meaningful
 * moments (a run starts or settles, an assistant turn ends, a tool starts), throttled to one
 * generation per {@link ProgramStatusLineOptions.throttleMs}. Generation is fire-and-forget: it never
 * delays or blocks a run, and when a call fails the reporter simply keeps the last known line (or
 * falls back to the plain task name).
 */
export class ProgramStatusLine {
	private readonly complete: StatusLineCompleter;
	private readonly task: () => string | undefined;
	private readonly onLine: (line: string) => void;
	private readonly throttleMs: number;
	/** Recent tool activity, oldest first: `bash(npm run build)`. */
	private readonly tools: string[] = [];
	/** The first text line of the latest assistant turn: what the agent just said it is doing. */
	private said = "";
	private lastAttempt: number | undefined;
	private generating = false;

	constructor(options: ProgramStatusLineOptions) {
		this.complete = options.complete;
		this.task = options.task;
		this.onLine = options.onLine;
		this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
	}

	/** Feed an agent event: it updates the activity digest and refreshes the line at run moments. */
	handleEvent(event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
				// A new run's activity replaces the previous run's.
				this.tools.length = 0;
				this.said = "";
				break;
			case "tool_execution_start":
				this.noteTool(event.toolName, event.args);
				break;
			case "message_end":
				if (event.message.role !== "assistant") return;
				this.noteSaid(event.message);
				break;
			case "agent_settled":
			case "compaction_end":
				break;
			default:
				return;
		}
		this.refresh();
	}

	/** Forget the previous session's activity and allow an immediate refresh. */
	reset(): void {
		this.tools.length = 0;
		this.said = "";
		this.lastAttempt = undefined;
	}

	private noteTool(name: string, args: unknown): void {
		const hint = toolHint(args);
		this.tools.push(hint ? `${name}(${hint})` : name);
		if (this.tools.length > MAX_TOOL_EVENTS) this.tools.shift();
	}

	private noteSaid(message: AssistantMessage): void {
		const text = message.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join(" ");
		const line = text.split(/\r?\n/, 1)[0]?.trim();
		if (line) this.said = line.slice(0, MAX_SAID_CHARS);
	}

	private refresh(): void {
		const now = Date.now();
		if (this.generating || (this.lastAttempt !== undefined && now - this.lastAttempt < this.throttleMs)) return;
		this.lastAttempt = now;
		this.generating = true;
		void this.generate().finally(() => {
			this.generating = false;
		});
	}

	/** One generation. A failed or empty call is silent: the record keeps its last known line. */
	private async generate(): Promise<void> {
		try {
			const line = await this.complete(statusPrompt(this.task(), this.activityDigest()));
			if (line) this.onLine(line);
		} catch {
			// best-effort: never let status generation surface as an error
		}
	}

	private activityDigest(): string {
		const parts = [...this.tools, ...(this.said ? [`said: ${this.said}`] : [])];
		return parts.length > 0 ? parts.join("; ") : "nothing yet";
	}
}

/** How many recent tool events the digest keeps. */
const MAX_TOOL_EVENTS = 5;
/** How much of the latest assistant sentence the digest keeps. */
const MAX_SAID_CHARS = 160;
/** Digest hints keep one line readable; the phrase stays well under the record's `msg` limit. */
const MAX_HINT_CHARS = 80;

/** The arguments a tool call's hint is taken from, most telling first. */
const TOOL_HINT_KEYS = ["command", "path", "file_path", "pattern", "url", "query", "description"];

/**
 * The most telling string argument of a tool call, for the activity digest. Tool arguments are
 * model output and arrive untyped (`args: any` on the event), so the shape is checked here.
 */
function toolHint(args: unknown): string {
	if (typeof args !== "object" || args === null) return "";
	const record = args as Record<string, unknown>; // one cast: the event's `args` is `any` by declaration
	for (const key of TOOL_HINT_KEYS) {
		const value = record[key];
		if (typeof value === "string" && value) return value.replace(/\s+/g, " ").trim().slice(0, MAX_HINT_CHARS);
	}
	return "";
}

/** The status prompt: one short present-tense phrase for what the agent is doing. */
function statusPrompt(task: string | undefined, activity: string): string {
	const name = task?.trim().slice(0, 200) || "unknown";
	return `What is a coding agent doing right now? Reply with ONLY one short phrase (3-8 words, present tense), like "refactoring the resolver" or "waiting on a build" — no quotes, no period, no explanation.\n\nTask: ${name}\nRecent activity: ${activity}`;
}

/** The status phrase from a completion: its first text line, quotes and trailing period trimmed. */
function statusLineFrom(response: AssistantMessage): string | undefined {
	const text = response.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join(" ");
	const line = text
		.split(/\r?\n/, 1)[0]
		?.replace(/^["'\s]+|["'\s.]+$/g, "")
		.slice(0, 80)
		.trim();
	return line || undefined;
}

/**
 * Pinned status models, in order: FLASH-class legs on a serving leg that honors `reasoning:{effort:"none"}`,
 * so the completion cannot be eaten by thinking (the shared maxTokens budget with the reasoning
 * budget makes reasoning legs answer with `finish_reason=length` and empty content). The call
 * follows the proven title-generation trick (pi-title): the pinned model with thinking disabled
 * first, then the session model whose thinking cannot be disabled — where the 1024-token headroom
 * absorbs its thinking instead. `timeoutMs` keeps a hung request from holding the `generating` flag
 * forever. Everything a candidate fails at (alias gone, leg 4xx, timeout) just moves to the next.
 *
 * Sub-rate legs first with a PAYG tail, so the line always lands: `title` is the proxy's purpose
 * group (routing lives in litellm, so re-pointing it never needs a pi build), `mimo26f` the interim
 * chat chain. Resolved per use — an id the catalog no longer has is skipped rather than calling it:
 * a removed name (like the old `mimo26f-pay` pin) must cost a skipped candidate, not a 400.
 */
const STATUS_MODEL_PROVIDER = "litellm";
const STATUS_MODEL_IDS = ["title", "mimo26f"];
/** Headroom for the session-model fallback leg: its thinking and answer together fit well below. */
const STATUS_MAX_TOKENS = 1024;
const STATUS_TIMEOUT_MS = 30_000;

/**
 * The {@link StatusLineCompleter} behind {@link ProgramStatusLine}: completes the status prompt on
 * the pinned flash models (see {@link STATUS_MODEL_IDS}) with thinking disabled, falling back to
 * the session model. Returns undefined when none is usable, which keeps the record on its last
 * known line.
 */
export function modelStatusCompleter(
	getModelRegistry: () => ModelRegistry | undefined,
	getSessionModel: () => Model<Api> | undefined,
): StatusLineCompleter {
	return async (prompt) => {
		const registry = getModelRegistry();
		if (!registry) return undefined;
		const candidates: Array<{ model: Model<Api>; thinkingOff: boolean }> = [];
		const addCandidate = (model: Model<Api> | undefined, thinkingOff: boolean) => {
			if (!model || !registry.hasConfiguredAuth(model)) return;
			if (candidates.some((candidate) => candidate.model === model)) return;
			candidates.push({ model, thinkingOff });
		};
		for (const id of STATUS_MODEL_IDS) addCandidate(registry.find(STATUS_MODEL_PROVIDER, id), true);
		addCandidate(getSessionModel(), false);
		for (const candidate of candidates) {
			try {
				const response = await registry.complete(
					candidate.model,
					{
						messages: [
							{
								role: "user",
								content: [{ type: "text", text: prompt }],
								timestamp: Date.now(),
							},
						],
					},
					{
						maxTokens: STATUS_MAX_TOKENS,
						timeoutMs: STATUS_TIMEOUT_MS,
						cacheRetention: "none",
						// Merged into the request body last; the pinned model's leg honors it and
						// anything else ignores it harmlessly.
						...(candidate.thinkingOff ? { samplingParams: { reasoning: { effort: "none" } } } : {}),
					},
				);
				const line = statusLineFrom(response);
				if (line) return line;
			} catch {
				// candidate failed → try the next
			}
		}
		return undefined;
	};
}
