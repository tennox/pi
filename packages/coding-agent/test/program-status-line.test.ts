import type { Api, AssistantMessage, Model, ModelsApiStreamOptions } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import type { ModelRegistry } from "../src/core/model-registry.ts";
import { modelStatusCompleter, ProgramStatusLine } from "../src/modes/interactive/program-status-line.ts";

/** Lets pending generations (which are fire-and-forget promises) settle. */
function flush(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function assistantText(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
	} as AssistantMessage;
}

function toolStart(toolName: string, args: unknown): AgentSessionEvent {
	return { type: "tool_execution_start", toolCallId: "call-1", toolName, args };
}

function assistantEnd(text: string): AgentSessionEvent {
	return { type: "message_end", message: assistantText(text) };
}

const settled: AgentSessionEvent = { type: "agent_settled", aborted: false };

/** One generator with a stub completer and captured prompts. */
function setup(options: { throttleMs?: number; task?: string } = {}) {
	const prompts: string[] = [];
	const lines: string[] = [];
	const complete = vi.fn(async (prompt: string) => {
		prompts.push(prompt);
		return "refactoring the resolver";
	});
	const generator = new ProgramStatusLine({
		complete,
		task: () => options.task ?? "+nix/config · wayfind",
		onLine: (line) => lines.push(line),
		throttleMs: options.throttleMs,
	});
	return { generator, complete, prompts, lines };
}

describe("ProgramStatusLine", () => {
	it("generates at run moments and hands the phrase over", async () => {
		const { generator, complete, lines } = setup();
		generator.handleEvent({ type: "agent_start" });
		await flush();
		expect(complete).toHaveBeenCalledTimes(1);
		expect(lines).toEqual(["refactoring the resolver"]);
	});

	it("refreshes at activity moments and at a settle", async () => {
		const { generator, complete } = setup({ throttleMs: 0 });
		generator.handleEvent(toolStart("bash", { command: "npm run build" }));
		await flush();
		generator.handleEvent(assistantEnd("done"));
		await flush();
		generator.handleEvent(settled);
		await flush();
		expect(complete).toHaveBeenCalledTimes(3);
	});

	it("throttles to one generation per window", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(0);
			const { generator, complete } = setup({ throttleMs: 15_000 });
			generator.handleEvent(settled);
			generator.handleEvent(assistantEnd("done"));
			await flush();
			expect(complete).toHaveBeenCalledTimes(1);
			vi.setSystemTime(14_999);
			generator.handleEvent(settled);
			await flush();
			expect(complete).toHaveBeenCalledTimes(1);
			vi.setSystemTime(15_000);
			generator.handleEvent(settled);
			await flush();
			expect(complete).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("tells the task and a digest of recent tools and words", async () => {
		const { generator, prompts } = setup({ throttleMs: 0 });
		generator.handleEvent(toolStart("bash", { command: "npm run build" }));
		await flush();
		generator.handleEvent(toolStart("edit", { file_path: "src/resolver.ts" }));
		await flush();
		generator.handleEvent(assistantEnd("Let me refactor the resolver\nsecond line"));
		await flush();
		const prompt = prompts.at(-1)!;
		expect(prompt).toContain("Task: +nix/config · wayfind");
		expect(prompt).toContain("bash(npm run build)");
		expect(prompt).toContain("edit(src/resolver.ts)");
		expect(prompt).toContain("said: Let me refactor the resolver");
		expect(prompt).not.toContain("second line");
	});

	it("starts a new run's digest empty", async () => {
		const { generator, prompts } = setup({ throttleMs: 0 });
		generator.handleEvent(toolStart("bash", { command: "npm run build" }));
		await flush();
		generator.handleEvent({ type: "agent_start" });
		await flush();
		expect(prompts.at(-1)).toContain("Recent activity: nothing yet");
	});

	it("stays silent when generation fails or yields nothing, and recovers after reset", async () => {
		const lines: string[] = [];
		const complete = vi
			.fn<() => Promise<string | undefined>>()
			.mockRejectedValueOnce(new Error("leg 4xx"))
			.mockResolvedValueOnce(undefined)
			.mockResolvedValue("waiting on a build");
		const generator = new ProgramStatusLine({
			complete,
			task: () => "Fix login",
			onLine: (line) => lines.push(line),
			throttleMs: 0,
		});
		generator.handleEvent(settled);
		await flush();
		generator.handleEvent(settled);
		await flush();
		expect(lines).toEqual([]);
		generator.reset();
		generator.handleEvent(settled);
		await flush();
		expect(lines).toEqual(["waiting on a build"]);
	});

	it("ignores events outside the run moments", async () => {
		const { generator, complete } = setup({ throttleMs: 0 });
		generator.handleEvent({ type: "queue_update", steering: [], followUp: [] });
		generator.handleEvent({ type: "session_info_changed", name: "New" });
		await flush();
		expect(complete).not.toHaveBeenCalled();
	});
});

describe("modelStatusCompleter", () => {
	const pinned = { provider: "litellm", id: "title" } as unknown as Model<Api>;
	const session = { provider: "anthropic", id: "some-model" } as unknown as Model<Api>;

	/**
	 * A registry stub whose `complete` records the options each candidate was called with, and whose
	 * `find` answers per model id — the completer resolves its ids against the catalog, so a stub that
	 * ignores the id cannot tell a live pin from a removed one.
	 */
	function registryStub(byId: Record<string, Model<Api>>) {
		const calls: Array<{ model: Model<Api>; options: ModelsApiStreamOptions<Api> }> = [];
		const registry = {
			find: (_provider: string, id: string) => byId[id],
			hasConfiguredAuth: () => true,
			complete: async (model: Model<Api>, _context: unknown, options: ModelsApiStreamOptions<Api>) => {
				calls.push({ model, options });
				return assistantText('"refactoring the resolver."');
			},
		} as unknown as ModelRegistry;
		return { registry, calls };
	}

	it("pins the cheap model, disables its thinking, and guards the call", async () => {
		const { registry, calls } = registryStub({ title: pinned });
		const complete = modelStatusCompleter(
			() => registry,
			() => session,
		);
		await expect(complete("prompt")).resolves.toBe("refactoring the resolver");
		expect(calls.map((call) => call.model)).toEqual([pinned]);
		expect(calls[0].options.maxTokens).toBe(1024);
		expect(calls[0].options.timeoutMs).toBe(30_000);
		expect(calls[0].options.cacheRetention).toBe("none");
		expect(calls[0].options.samplingParams).toEqual({ reasoning: { effort: "none" } });
	});

	it("falls back to the session model without the thinking knob", async () => {
		const calls: Array<{ model: Model<Api>; options: ModelsApiStreamOptions<Api> }> = [];
		const completeMock = vi.fn(async (model: Model<Api>, _context: unknown, options: ModelsApiStreamOptions<Api>) => {
			calls.push({ model, options });
			if (model === pinned) throw new Error("leg 4xx");
			return assistantText("waiting on a build");
		});
		const registry = {
			find: (_provider: string, id: string) => (id === "title" ? pinned : undefined),
			hasConfiguredAuth: () => true,
			complete: completeMock,
		} as unknown as ModelRegistry;
		const complete = modelStatusCompleter(
			() => registry,
			() => session,
		);
		await expect(complete("prompt")).resolves.toBe("waiting on a build");
		expect(calls.map((call) => call.model)).toEqual([pinned, session]);
		expect(calls[0].options.samplingParams).toEqual({ reasoning: { effort: "none" } });
		expect(calls[1].options.samplingParams).toBeUndefined();
	});

	it("skips an id the catalog no longer has and uses the next one", async () => {
		// Regression: a pinned name that no longer exists must cost a skipped candidate, not a 400.
		const interim = { provider: "litellm", id: "mimo26f" } as unknown as Model<Api>;
		const { registry, calls } = registryStub({ mimo26f: interim });
		const complete = modelStatusCompleter(
			() => registry,
			() => session,
		);
		await expect(complete("prompt")).resolves.toBe("refactoring the resolver");
		expect(calls.map((call) => call.model)).toEqual([interim]);
	});

	it("returns nothing when every candidate fails or none is usable", async () => {
		const completeMock = vi.fn(async () => {
			throw new Error("leg 4xx");
		});
		const registry = {
			find: (_provider: string, id: string) => (id === "title" ? pinned : undefined),
			hasConfiguredAuth: () => true,
			complete: completeMock,
		} as unknown as ModelRegistry;
		const complete = modelStatusCompleter(
			() => registry,
			() => session,
		);
		await expect(complete("prompt")).resolves.toBeUndefined();
		expect(completeMock).toHaveBeenCalledTimes(2);

		const empty = { find: () => undefined, hasConfiguredAuth: () => false } as unknown as ModelRegistry;
		const withoutModels = modelStatusCompleter(
			() => empty,
			() => undefined,
		);
		await expect(withoutModels("prompt")).resolves.toBeUndefined();
		expect(completeMock).toHaveBeenCalledTimes(2);
	});
});
