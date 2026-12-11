import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ProgramStatus, Terminal } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import {
	dialogBlockedStatus,
	EXTENSION_BLOCKED_SOURCE,
	ProgramStatusReporter,
} from "../src/modes/interactive/program-status-reporter.ts";

function setup(sessionName?: string, registryId?: string) {
	const reports: ProgramStatus[] = [];
	const terminal = { setProgramStatus: (status: ProgramStatus) => reports.push(status) } as unknown as Terminal;
	const session = { name: sessionName };
	const reporter = new ProgramStatusReporter(
		() => terminal,
		() => session.name,
		() => registryId,
	);
	const send = (...events: AgentSessionEvent[]) => {
		for (const event of events) reporter.handleEvent(event);
	};
	const last = () => {
		const { app: _app, ...status } = reports.at(-1)!;
		return Object.fromEntries(Object.entries(status).filter(([, value]) => value !== undefined));
	};
	return { reporter, reports, session, send, last };
}

function assistantEnd(stopReason: AssistantMessage["stopReason"], errorMessage?: string): AgentSessionEvent {
	const message = {
		role: "assistant",
		content: [{ type: "text", text: "secret assistant output" }],
		stopReason,
		errorMessage,
	} as AssistantMessage;
	return { type: "message_end", message };
}

const settled: AgentSessionEvent = { type: "agent_settled", aborted: false };

const compactionEnd = (
	reason: "manual" | "threshold" | "overflow",
	options: { aborted?: boolean; errorMessage?: string } = {},
): AgentSessionEvent => ({
	type: "compaction_end",
	reason,
	result: undefined,
	aborted: options.aborted ?? false,
	willRetry: false,
	errorMessage: options.errorMessage,
});

// #10607
describe("ProgramStatusReporter", () => {
	it("reports idle, working during a run, and done once it settles", () => {
		const { reporter, reports, send, last } = setup("Fix login");
		reporter.report();
		expect(reports.at(-1)).toEqual({ state: "idle", app: "pi", title: "Fix login", message: "Fix login" });

		send({ type: "agent_start" });
		expect(last()).toEqual({ state: "working", title: "Fix login", message: "Fix login" });

		send(assistantEnd("toolUse"), assistantEnd("stop"));
		expect(last()).toEqual({ state: "working", title: "Fix login", message: "Fix login" });

		send(settled);
		expect(last()).toEqual({ state: "done", title: "Fix login", message: "Fix login" });
		expect(JSON.stringify(reports)).not.toContain("secret assistant output");
	});

	it("reports only the outcome of the run: retried errors, final errors, and aborts", () => {
		const { send, last } = setup();
		send({ type: "agent_start" }, assistantEnd("error", "overloaded"), assistantEnd("stop"), settled);
		expect(last()).toEqual({ state: "done" });

		send({ type: "agent_start" }, assistantEnd("error", "Invalid API key\n{details}"), settled);
		expect(last()).toEqual({ state: "error", message: "Invalid API key" });

		send({ type: "agent_start" }, assistantEnd("aborted"), { type: "agent_settled", aborted: true });
		expect(last()).toEqual({ state: "idle" });

		// Aborted after a successful response, for example in an agent_before_settle hook or a retry delay.
		send({ type: "agent_start" }, assistantEnd("stop"), { type: "agent_settled", aborted: true });
		expect(last()).toEqual({ state: "idle" });
	});

	it("reports a failed recovery compaction as the run's error unless a later response succeeds", () => {
		const { send, last } = setup();
		send(
			{ type: "agent_start" },
			assistantEnd("length"),
			{ type: "compaction_start", reason: "overflow" },
			compactionEnd("overflow", { errorMessage: "Compaction failed\nstack" }),
			settled,
		);
		expect(last()).toEqual({ state: "error", message: "Compaction failed" });

		send(
			{ type: "agent_start" },
			{ type: "compaction_start", reason: "threshold" },
			compactionEnd("threshold", { errorMessage: "Compaction failed" }),
			assistantEnd("stop"),
			settled,
		);
		expect(last()).toEqual({ state: "done" });
	});

	it("reports compaction inside a run and the result of a manual compaction", () => {
		const { send, last } = setup("Session");
		send({ type: "agent_start" }, { type: "compaction_start", reason: "threshold" });
		expect(last()).toEqual({ state: "working", title: "Session", message: "Compacting context" });
		send(compactionEnd("threshold"));
		expect(last()).toEqual({ state: "working", title: "Session", message: "Session" });
		send(assistantEnd("stop"), settled);

		send({ type: "compaction_start", reason: "manual" }, compactionEnd("manual"));
		expect(last()).toEqual({ state: "done", title: "Session", message: "Session" });
		send({ type: "compaction_start", reason: "manual" }, compactionEnd("manual", { errorMessage: "No model" }));
		expect(last()).toEqual({ state: "error", title: "Session", message: "No model" });
		send({ type: "compaction_start", reason: "manual" }, compactionEnd("manual", { aborted: true }));
		expect(last()).toEqual({ state: "idle", title: "Session", message: "Session" });
	});

	it("reports the most recent open dialog and the underlying state once all close", () => {
		const { reporter, send, last } = setup();
		send({ type: "agent_start" });
		reporter.setBlocked("extension-selector", { kind: "permission", message: "Allow bash?" });
		reporter.setBlocked("login", { kind: "auth", message: "Log in to Anthropic" });
		// The question leads the record: `title` is what a client shows where a label belongs.
		expect(last()).toEqual({
			state: "blocked",
			kind: "auth",
			message: "Log in to Anthropic",
			title: "Log in to Anthropic",
		});

		// The run settles while the selector is still open.
		reporter.setBlocked("login", undefined);
		send(assistantEnd("stop"), settled);
		expect(last()).toEqual({ state: "blocked", kind: "permission", message: "Allow bash?", title: "Allow bash?" });

		// Reopening a source replaces its dialog instead of stacking a second one.
		reporter.setBlocked("extension-selector", { kind: "question", message: "Pick one" });
		expect(last()).toEqual({ state: "blocked", kind: "question", message: "Pick one", title: "Pick one" });
		reporter.setBlocked("extension-selector", undefined);
		expect(last()).toEqual({ state: "done" });
	});

	it("sends each status once and follows session name changes", () => {
		const { reporter, reports, session, send, last } = setup("Old");
		send({ type: "agent_start" }, { type: "turn_start" } as AgentSessionEvent, assistantEnd("toolUse"));
		reporter.report();
		expect(reports).toHaveLength(1);

		session.name = "New";
		send({ type: "session_info_changed", name: "New" });
		expect(last()).toEqual({ state: "working", title: "New", message: "New" });
	});

	it("returns to idle when the session is replaced", () => {
		const { reporter, send, last } = setup();
		send({ type: "agent_start" }, assistantEnd("stop"), settled);
		reporter.reset();
		expect(last()).toEqual({ state: "idle" });
	});
});

// ctx.ui.setProgramStatus() lifecycle: one shared "extension" source that survives a settle,
// then clears itself so a stale question never lights the board again (design: osc7501 proposal, option A).
describe("ProgramStatusReporter extension program status", () => {
	it("reports the extension's status and returns to the prior state when it is cleared", () => {
		const { reporter, last } = setup("Fix login");
		reporter.setBlocked(EXTENSION_BLOCKED_SOURCE, { kind: "question", message: "Approve deploy?" });
		expect(last()).toEqual({
			state: "blocked",
			kind: "question",
			title: "Approve deploy?",
			message: "Fix login · Approve deploy?",
		});

		reporter.setBlocked(EXTENSION_BLOCKED_SOURCE, undefined);
		expect(last()).toEqual({ state: "idle", title: "Fix login", message: "Fix login" });
	});

	it("persists across agent_settled and clears on the next agent_start", () => {
		const { reporter, send, last } = setup("Fix login");
		send({ type: "agent_start" });
		reporter.setBlocked(EXTENSION_BLOCKED_SOURCE, { kind: "question", message: "Approve deploy?" });
		send(assistantEnd("stop"), settled);
		expect(last()).toEqual({
			state: "blocked",
			kind: "question",
			title: "Approve deploy?",
			message: "Fix login · Approve deploy?",
		});

		// The user answered: the run resumes and the standing question no longer applies.
		send({ type: "agent_start" });
		expect(last()).toEqual({ state: "working", title: "Fix login", message: "Fix login" });
	});

	it("clears the extension's status when the session is replaced", () => {
		const { reporter, send, last } = setup();
		send({ type: "agent_start" }, assistantEnd("stop"), settled);
		reporter.setBlocked(EXTENSION_BLOCKED_SOURCE, { kind: "permission", message: "Allow bash?" });
		expect(last()).toEqual({ state: "blocked", kind: "permission", title: "Allow bash?", message: "Allow bash?" });

		reporter.reset();
		expect(last()).toEqual({ state: "idle" });
	});

	it("shares recency with dialog sources: most recent wins, each clears only its own", () => {
		const { reporter, last } = setup();
		reporter.setBlocked("extension-dialog", { kind: "question", message: "Pick a target?" });
		reporter.setBlocked(EXTENSION_BLOCKED_SOURCE, { kind: "permission", message: "Approve deploy?" });
		expect(last()).toEqual({
			state: "blocked",
			kind: "permission",
			title: "Approve deploy?",
			message: "Approve deploy?",
		});

		// Clearing the extension source falls back to the dialog that is still open.
		reporter.setBlocked(EXTENSION_BLOCKED_SOURCE, undefined);
		expect(last()).toEqual({
			state: "blocked",
			kind: "question",
			title: "Pick a target?",
			message: "Pick a target?",
		});

		// The dialog's own clear does not touch the extension source.
		reporter.setBlocked(EXTENSION_BLOCKED_SOURCE, { kind: "auth", message: "Log in to Anthropic" });
		reporter.setBlocked("extension-dialog", undefined);
		expect(last()).toEqual({
			state: "blocked",
			kind: "auth",
			title: "Log in to Anthropic",
			message: "Log in to Anthropic",
		});
	});

	it("clears only the extension source on agent_start, keeping an open dialog blocked", () => {
		const { reporter, send, last } = setup();
		reporter.setBlocked("extension-dialog", { kind: "question", message: "Pick a target?" });
		reporter.setBlocked(EXTENSION_BLOCKED_SOURCE, { kind: "permission", message: "Approve deploy?" });

		send({ type: "agent_start" });
		expect(last()).toEqual({
			state: "blocked",
			kind: "question",
			title: "Pick a target?",
			message: "Pick a target?",
		});
	});
});

// The record every report addresses, so a consumer that resolves agents by their
// `+agent/registry` id finds this pane's live record (wayfind 2026-12-10).
describe("ProgramStatusReporter record id", () => {
	it("addresses the agent/<registry id> record, dashes stripped to fit the id segment", () => {
		const { send, last } = setup("Fix login", "01a25c89-c60e-7a5b-bfda-0c064ba4e565");
		send({ type: "agent_start" });
		expect(last()).toEqual({
			state: "working",
			title: "Fix login",
			message: "Fix login",
			id: "agent/01a25c89c60e7a5bbfda0c064ba4e565",
		});
	});

	it("keeps the id across a settle, on the done record", () => {
		const { send, last } = setup(undefined, "abc123");
		send({ type: "agent_start" }, assistantEnd("stop"), settled);
		expect(last()).toEqual({ state: "done", id: "agent/abc123" });
	});

	it("reports the root record when no registry id is known", () => {
		const { send, last } = setup();
		send({ type: "agent_start" });
		expect(last()).toEqual({ state: "working" });
	});
});

describe("ProgramStatusReporter blocked title", () => {
	it("leads the record with the question the dialog asks, first line only", () => {
		const { reporter, last } = setup(undefined, "abc123");
		reporter.setBlocked(
			"dialog",
			dialogBlockedStatus("question", "Deploy wayfinder map to prod?\n/Users/manu/dev/nix/config"),
		);
		expect(last()).toEqual({
			state: "blocked",
			kind: "question",
			title: "Deploy wayfinder map to prod?",
			message: "Deploy wayfinder map to prod? · /Users/manu/dev/nix/config",
			id: "agent/abc123",
		});
	});

	it("keeps the session name beside the question context in the message", () => {
		const { reporter, last } = setup("+nix/config · wayfind");
		reporter.setBlocked(
			"dialog",
			dialogBlockedStatus("question", "Deploy wayfinder map to prod?\n/Users/manu/dev/nix/config"),
		);
		expect(last()).toEqual({
			state: "blocked",
			kind: "question",
			title: "Deploy wayfinder map to prod?",
			message: "+nix/config · wayfind · Deploy wayfinder map to prod? · /Users/manu/dev/nix/config",
		});
	});
});

// The LLM-generated activity line (`msg`) beside the session name (`title`), so a consumer
// shows both what the agent is and what it is doing (wayfind 2026-12-10).
describe("ProgramStatusReporter activity line", () => {
	it("reports the generated line as the message of working, done, and idle records", () => {
		const { reporter, send, last } = setup("Fix login");
		reporter.setStatusLine("refactoring the resolver");
		send({ type: "agent_start" });
		expect(last()).toEqual({ state: "working", title: "Fix login", message: "refactoring the resolver" });
		send(assistantEnd("stop"), settled);
		expect(last()).toEqual({ state: "done", title: "Fix login", message: "refactoring the resolver" });
	});

	it("falls back to the plain task name when no line is known", () => {
		const { reporter, send, last } = setup("Fix login");
		send({ type: "agent_start" });
		expect(last()).toEqual({ state: "working", title: "Fix login", message: "Fix login" });
		reporter.setStatusLine("waiting on a build");
		expect(last()).toEqual({ state: "working", title: "Fix login", message: "waiting on a build" });
		// A replaced session starts without one again.
		reporter.reset();
		expect(last()).toEqual({ state: "idle", title: "Fix login", message: "Fix login" });
	});

	it("reports an error line as the message with the session name as title", () => {
		const { reporter, send, last } = setup("Fix login");
		reporter.setStatusLine("refactoring the resolver");
		send({ type: "agent_start" }, assistantEnd("error", "Invalid API key\n{details}"), settled);
		expect(last()).toEqual({ state: "error", title: "Fix login", message: "Invalid API key" });
	});
});
